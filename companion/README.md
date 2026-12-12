# madblox companion — Studio MCP broker skeleton

Desktop companion (issue [#2](https://github.com/reduce/madblox/issues/2)) that
spawns Roblox Studio's official MCP helper (`StudioMCP`) over stdio and
re-exposes it to MCP clients over **loopback HTTP (127.0.0.1 only)**.

**Current slice (issue #3): chat with a user-configured agent, Explorer
selection context, and approval modes** on top of the #2 broker. Writes
exist only behind classification + the approval gate (below); there is
still no publish endpoint owned by madblox, and no credential handling.

**Issue #4 adds the in-companion playtest loop:** gated play-session
start/stop for a selected `studio_id`, screenshot+console evidence
capture attached to the session (and usable as agent context), and a
bounded headless fix loop (run → capture → evaluate → one approved
fix iteration → re-run; cap default 5, `EXHAUSTED` ≠ `ERROR`). See
"Playtest loop (issue #4)" below. Play/input tools stay write-class
and screenshot/console tools read-class, per the existing
classification table.

**Issue #7 adds the Blender sidecar asset pipeline:** an external
Blender MCP server (GPL-3.0 upstream, launched as an unmodified separate
process — never vendored, decision 004) generates a model that is
exported to GLB/FBX, uploaded credential-free via Studio's
`open_cloud_invoke`, moderation-polled, import-checked, and inserted
into the place — every step behind the same approval gate. See
"Blender sidecar asset pipeline (issue #7)" below.

**Issue #9 adds studio-grade extras:** multi-client playtests (N
concurrent clients, per-client evidence, one aggregate verdict),
a profiling pass with structured hotspot reports (read-class
fallback when the helper advertises no profiling tool), and
liveops Open Cloud analytics Q&A via the bundled
`madblox-liveops` skill — every liveops operation write-gated.
See "Studio-grade extras (issue #9)" below. Thumbnails/icons and
any credit marketplace stay explicitly out of scope.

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
| `MADBLOX_BLENDER_MCP_CMD` | External Blender MCP server command line, whitespace-split (path + args). Unset = sidecar not configured (diagnostic, no hang) |
| `MADBLOX_BLENDER_MCP_VERSION` | Pinned upstream version recorded for that install (reproducibility; unset = `BLENDER_SIDECAR_VERSION_UNPINNED` warn) |
| `MADBLOX_BLENDER_MCP_RELEASE_URL` | Pinned upstream release URL the binary was downloaded from (config only; madblox downloads nothing) |
| `MADBLOX_BLENDER_GENERATE_TOOL` / `MADBLOX_BLENDER_EXPORT_TOOL` | Sidecar tool names (default `generate_model` / `export_model`) |
| `MADBLOX_BLENDER_TIMEOUT_MS` | Sidecar handshake/request timeout (default `5000`) |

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
- **Playtest session control** (`src/playtest/session.ts`): gated
  `start_stop_play` start/stop per `studio_id` through the shared
  approval gate (never a forked gate), plus read-class evidence
  capture (`get_console_output` + `screen_capture`) recorded as
  structured evidence on the session. Unknown studio ids are
  refused with an `UNKNOWN_STUDIO_ID` diagnostic before the gate
  or executor is touched.
- **Bounded fix loop** (`src/playtest/fixLoop.ts`): per run —
  start → capture → stop → evaluate → (on FAIL) one fix iteration
  via the existing `runChatTurn` seam → re-run. Cap counts fix
  attempts (default 5 per `loops/playtest-fix-loop.yaml`).
  Verdicts: `PASS`, `EXHAUSTED` (cap spent, all runs failed),
  `ERROR` (harness failure, aborts immediately), `STOPPED` (fix
  iteration applied nothing — denied/provider/no-op).
- **Playtest HTTP** (in `src/httpServer.ts`): `POST /playtest/start`
  `{studioId}`, `POST /playtest/stop` `{sessionId}`,
  `GET /playtest/status?sessionId=`, `POST /playtest/evidence`
  `{sessionId}`. Loopback-only like every other route; denials
  `403`, unknown studio/session `404`, harness failures `502`.
- **Blender sidecar** (`src/blender/sidecar.ts` + `config.ts`): spawns the
  user-installed external Blender MCP server over stdio (official SDK
  client, same transport as the Studio broker), health-checks it
  (`tools/list`), and shuts it down cleanly. Missing/unconfigured/broken
  sidecars are diagnostics (`BLENDER_SIDECAR_NOT_CONFIGURED`,
  `BLENDER_SIDECAR_MISSING`, `BLENDER_SIDECAR_NOT_RESPONDING`,
  `BLENDER_TOOL_NOT_FOUND`) — never hangs, never throws.
- **Asset pipeline** (`src/assets/pipeline.ts`, `openCloud.ts`):
  prompt → gated generate → export GLB/FBX → triangle-limit check →
  gated credential-free Open Cloud upload via Studio `open_cloud_invoke`
  (Studio holds credentials/scopes; scopes recorded per job) →
  moderation polling (poll-don't-retry; uploads are permanent) →
  import check → gated `fetch_asset` insertion, with the in-place asset
  reference recorded on the job. Per-job evidence + history retained.
- **Asset HTTP** (in `src/httpServer.ts`): `POST /assets/jobs`
  `{prompt, name?, format?, studioId?}` → `202` job (runs in background),
  `GET /assets/jobs`, `GET /assets/jobs/<id>`, `POST /assets/jobs/<id>/cancel`,
  `GET /blender/health`. Loopback-only, shared gate; the handle also
  exposes `http.blender` / `http.assets`.
- **Animation HTTP** (in `src/httpServer.ts`, routes from
  `src/animation/http.ts`, jobs from `src/animation/job.ts`):
  `POST /animation/jobs` `{prompt, name?, rigType? ("r6"|"r15"),
  clipName?, format? ("glb"|"fbx"), studioId?, auditFrameCount?}` →
  `202` job (generation + rig validation + visual audit run in
  background), `GET /animation/jobs`, `GET /animation/jobs/ID`
  (audit attached once captured; `404` unknown id),
  `POST /animation/jobs/ID/cancel`, `GET /animation/jobs/ID/audit`
  (`404` before capture), `POST /animation/jobs/ID/audit`
  `{decision: "approve"|"reject", reason?}` — approve runs the gated
  insert and completes the job with its insert ref; reject is
  terminal and inserts nothing. Loopback-only, shared gate; the
  handle also exposes `http.animation`. No new env vars: jobs reuse
  the broker port (`MADBLOX_BROKER_PORT`) and the Blender sidecar
  config (`MADBLOX_BLENDER_MCP_CMD`, see `GET /blender/health`).
  `main.ts` builds the `AnimationJobService` from the same Blender
  sidecar + Open Cloud transport instances handed to the server for
  `/assets/*` (one sidecar supervision, one gate); its pipeline has
  no place inserter, so insertion waits for audit approval.

## Tool classification (official Studio MCP taxonomy, research §4.1)

| Class | Tools |
|---|---|
| read | `list_roblox_studios`, `get_studio_state`, `search_game_tree`, `inspect_instance`, `list_place`, `script_read`, `script_search`, `script_grep`, `get_console_output`, `screen_capture`, `http_get`, `search_asset`, `wait_job_finished`, `skill` |
| write | `multi_edit`, `execute_luau`, `start_stop_play`, `character_navigation`, `user_keyboard_input`, `user_mouse_input`, `subagent`, `generate_animation`, `generate_mesh`, `generate_material`, `generate_procedural_model`, `generate_avatar`, `insert_asset`, `upload_image`, `store_image`, `open_place`, `save_place`, `close_place`, `submit_feedback`, `open_cloud_invoke` (all liveops analytics operations ride this, see below), `blender_generate_model`, `blender_export_model`, `generate_asset`, `upload_model`, `store_asset`, `fetch_asset`, `get_microprofile_capture`, `get_profile_capture`, `microprofile_capture`, `get_script_profile` (profiling candidates, #9 — unverified names, explicit write) |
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

## Playtest loop (issue #4)

Official playtest surface (research §4.1; creator docs
https://create.roblox.com/docs/studio/mcp — tool names and the
per-call `studio_id` are documented there; argument schemas are
not, see Guesses):

| Tool | Class | Use in this slice |
|---|---|---|
| `start_stop_play` | write | Start/stop play for one `studio_id`; gated start/stop |
| `character_navigation`, `user_keyboard_input`, `user_mouse_input` | write | Scenario input tools (already write-class; available to agents via gated `/tools/call` and chat turns) |
| `get_console_output` | read | Console evidence lines |
| `screen_capture` | read | Screenshot evidence (image data + caption) |

No new classification was needed: the #3 table already classes
play/input as write and screenshot/console as read/observe; this
slice exercises exactly that split (tests pin it). Unknown tools
still default to write.

**Session API** (`src/playtest/session.ts`, `PlaytestController`):
`start({studioId, scenario})` (idempotent-stop semantics on stop;
one running session per studio), `captureEvidence(sessionId)` —
structured evidence `{consoleLines, consoleResult,
screenshotResult, screenshotSummary, text}` attached to the
session record — and `stop(sessionId)`. Evidence reaches an agent
as prompt context via `evidenceToContextText(evidence)` (the loop
prepends it to the fix prompt; `chatTurn.ts` is unchanged).

**Fix-loop contract** (`src/playtest/fixLoop.ts`,
`runPlaytestFixLoop`): each run starts play (gated), captures
evidence, stops play (gated, so fixes land in Edit mode),
evaluates, and on FAIL runs one fix iteration through
`runChatTurn` (provider proposes → shared gate → executor), then
re-runs the same scenario. `maxFixIterations` (default **5**)
counts fix attempts — worst case is cap+1 runs. Verdicts:
`PASS` / `EXHAUSTED` (cap spent; all iteration evidence returned) /
`ERROR` (harness failure: start/capture/stop/executor/unknown
studio — aborts immediately, distinct from `EXHAUSTED`) /
`STOPPED` (fix turn applied nothing). In `read_only` mode the
loop cannot start a playtest at all (start is write-class), so it
ends `ERROR` with the gate diagnostic — diagnose-and-report in
read-only is not reachable through play; use read tools instead.
The default evaluator is a documented heuristic (pass iff console
lines were captured and none report an error/exception); inject
`evaluate` for real criteria (expected balance/state).

**HTTP**: `POST /playtest/start` `{studioId}` (falls back to the
selected session), `POST /playtest/stop` `{sessionId}`,
`GET /playtest/status?sessionId=`, `POST /playtest/evidence`
`{sessionId, captureId?, iteration?}` — all loopback-only, same
shared gate. The handle returned by `startBrokerHttpServer` also
exposes the controller (`http.playtest`) for embedders.

**Guesses (unverified against live Studio):** argument shapes
`start_stop_play {studio_id, is_start}` and
`screen_capture {studio_id, capture_id}` come from secondary dumps
of the real server's `tools/list` schemas (official docs publish
names/descriptions and the `studio_id` rule, not schemas) and are
mirrored by the stub. Confirm against the live helper's
`tools/list` when Studio is available; the fix is localised to
`src/playtest/session.ts`. Result-envelope parsing (console lines,
screenshot summary) is deliberately tolerant of text/JSON/image
content shapes.

## Studio-grade extras (issue #9)

**Multi-client playtest** (`src/playtest/multi.ts`,
`MultiPlaytestController` wrapping the unchanged #4 single-client
controller): `startAll([{clientId, studioId, label?, scenario?}])`
starts one play session per client concurrently — each spec needs a
distinct `clientId` label and a distinct `studio_id` target
(duplicates refused up front; one running session per `studio_id`
remains the invariant). `captureAll(runId)` captures console +
screenshot evidence per client into that client's own record;
`stopAll(runId)` stops each running client. A client that fails to
start, capture, or evaluate never discards another client's
session or evidence — failures are per-client diagnostics.
`computeVerdict(runId, evaluate?)` aggregates over each client's
latest evidence (default evaluator: the #4 console heuristic):
per client PASS/FAIL, or ERROR when it has no evidence (harness
failure); aggregate **ERROR > FAIL > PASS**, with counts always
reported. `runMultiPlaytest` chains start → capture → verdict →
stop.

**Profiling pass** (`src/profiling/`, `ProfilingController`):
`runPass({studioId, sessionId?})` produces a structured
`ProfilingReport` ({supported, source, hotspots[], summary{...},
rawResults, text, diagnostics}) attached to the named playtest
session (`session.profilingReports`) and listed via
`listReports(sessionId?)`. The official Studio MCP tool list
(Creator Hub, fetched 2026-12-11) publishes **no dedicated
profiling/microprofile tool** — MicroProfiler analysis by an
MCP-connected agent is documented, but no tool name/schema is.
So the pass (1) tries candidate tool names
(`get_microprofile_capture`, `get_profile_capture`,
`microprofile_capture`, `get_script_profile` — GUESS, unobserved)
**only when the helper's `tools/list` advertises them**, through
the shared gate at their explicit write class (unknown tools still
default to write); denied/failed/no-hotspot candidates are
diagnostics, never silent; then (2) falls back to read-class
`get_studio_state` + `get_console_output` evidence (profile/frame
console lines surfaced), reporting `supported: false`,
`source: "read-class-fallback"` and a `PROFILING_UNSUPPORTED`
diagnostic. When neither yields anything the report is
`source: "none"` with `PROFILING_FAILED`. Hotspot parsing
(`parseHotspots`) is deliberately tolerant of JSON/text/structured
shapes; the raw result is kept on the report.

**Liveops** (`src/liveops/`, `LiveOpsClient` + bundled skill
`skills/madblox-liveops/SKILL.md`, original MIT text written for
madblox, routed by the existing #5 skills router): basic Open
Cloud analytics Q&A (DAU/MAU, visits, retention, revenue,
game-pass/developer-product sales, player sessions) via Studio's
`open_cloud_invoke` — Studio holds credentials/scopes, madblox
holds no key. **Classification table (conservative, decisions
002–003 + the official "some scopes can spend" warning): every
liveops operation is write-class**, allow-listed in
`LIVEOPS_OPERATIONS` (`daily_active_users`, `monthly_active_users`,
`visits`, `retention`, `revenue`, `game_passes`,
`developer_products`, `player_sessions`); unknown operations are
refused before the gate/executor. In `read_only` mode a query is
denied with `TOOL_WRITE_DENIED_READ_ONLY` and never reaches Studio.

**HTTP** (loopback-only, shared gate; handle exposes `http.multi`,
`http.profiling`, `http.liveops`): `POST /playtest/multi/start`
`{clients}`, `POST /playtest/multi/evidence` `{runId}`,
`POST /playtest/multi/stop` `{runId}`, `GET /playtest/multi/status?runId=`,
`POST /playtest/multi/verdict` `{runId}`, `POST /profiling/pass`
`{studioId?, sessionId?}`, `GET /profiling/reports?sessionId=`,
`POST /liveops/query` `{operation, params?, universeId?, question?}`
(denied → 403, unknown operation → 400, harness failure → 502).

**Explicitly not in scope (issue #9):** thumbnails/icons and any
credit marketplace — both stay out until demand proves out.

**Guesses (unverified against live Studio):** profiling candidate
tool names and hotspot field names, and the `open_cloud_invoke`
liveops argument shape (`{operation, ...params, universe_id}` —
mirrors the #7 asset transport's convention). Official docs publish
tool names/scopes, not these schemas. Confirm on a live helper and
adjust in `src/profiling/controller.ts` / `src/liveops/liveops.ts`
only. The demo criterion (multi-client playtest + profiling report
on a real place) remains blocked on a machine with Studio; headless
fake/stub proof is the gate here, never faked as live.


## Blender sidecar asset pipeline (issue #7)

Official surface (research §4.1–4.2, §5, §6 Phase 3): Studio's MCP
server already exposes `generate_*` / `insert_asset` / `upload_image` /
`store_image` and, credential-free, `open_cloud_invoke` — Studio holds
the Open Cloud credentials and per-user/per-game permission scopes, so
the companion client never sees an API key. The official 3D-import
workflow is: triangle-limit check → upload → **wait for moderation** →
insert → fix scale/rotation/textures. Uploads are **permanent**
owner/group assets, not deletable via Open Cloud — hence
poll-don't-retry (BloxBot pattern, research §3.8/§4.2).

**Licence posture (decision 004 §2 — binding).** The incumbent Blender
MCP server (`ahujasid/mcp-for-blender`, GPL-3.0, split-`LICENSE-MIT`
scope UNKNOWN) is **external-process only**: madblox launches/configures
the user's unmodified, self-installed server as a separate process and
ships **no** GPL code or text from it (or from sculta/Roqer/MifBlender).
The pinned installer is therefore *config, not vendoring*: download the
upstream release artifact named by `MADBLOX_BLENDER_MCP_RELEASE_URL` at
exactly `MADBLOX_BLENDER_MCP_VERSION` yourself (verify any upstream
hash), install it, and point `MADBLOX_BLENDER_MCP_CMD` at it
(`describePinnedInstaller` in `src/blender/config.ts` spells out the
steps). MifBlender remains a user-installed alternative for the same
reason (its server licence bars modified redistribution, decision 004).
No download is performed by madblox.

**State machine** (`src/assets/pipeline.ts`, headless, per-job evidence
and history retained):

```
queued → generating → exporting → uploading → awaiting_moderation
       → checking_import → inserting → completed
any active state → failed | denied | cancelled
```

- **Generate** — gated as `blender_generate_model` (write-class) through
  the shared approval gate *before* the sidecar is touched; capped
  retries (`maxGenerateAttempts`, default 2 total attempts).
- **Export** — GLB/FBX via the sidecar's export tool (local conversion,
  part of the approved generation). Triangle counts reported by either
  sidecar step are checked against the limit **before upload**.
- **Upload** — gated as `upload_model` (write-class), then one
  credential-free `open_cloud_invoke` upload via Studio
  (`StudioOpenCloudTransport`). **Attempted once**: a blind retry could
  create a duplicate permanent asset. Required operation scopes are
  recorded on the job (`open_cloud_invoke:upload_model`,
  `open_cloud_invoke:get_asset_status` — surfaced labels, not keys).
- **Moderation** — status is polled (`maxPolls` default 30,
  `pollIntervalMs` default 5000; HTTP-wirable) and never re-uploaded.
  Polling is part of the approved upload, so it does not re-prompt.
  Rejection → `ASSET_MODERATION_REJECTED` (service reason surfaced);
  still pending at cap → `ASSET_MODERATION_TIMEOUT`; unreadable →
  `ASSET_IMPORT_FAILED`. All carry hints (check Creator Dashboard, do
  not re-upload blindly).
- **Limits** — over-limit counts (local, service-reported, or polled)
  fail with `ASSET_TRIANGLE_LIMIT_EXCEEDED`; pre-upload detection means
  no permanent asset is created. Post-upload detection notes the asset
  is permanent and only a lower-density re-generation helps.
- **Insert** — approved assets are inserted in place via gated
  `fetch_asset` + Studio `insert_asset`; the resulting asset reference
  (`assetId`, inserted flag/summary) is recorded on the job. Without an
  inserter the reference is still recorded (insertion skipped, noted in
  evidence).
- **Cancel** — cooperative, checked between steps/polls
  (`ASSET_JOB_CANCELLED`); HTTP close cancels running jobs and closes
  the sidecar process.

**HTTP**: `GET /blender/health` (sidecar state/tools/config + diagnostics;
never hangs on a missing binary), `POST /assets/jobs` → `202` (job runs
in background — moderation can take minutes), `GET /assets/jobs`,
`GET /assets/jobs/<id>`, `POST /assets/jobs/<id>/cancel`. Loopback-only
like every route; unknown job `404`, invalid create `400`, terminal-job
cancel `409`.

**Sculta decision (recorded 2026-12-11, issue #7): deferred.** Sculta
(`wrong-nebula/sculta`, GPL-3.0 external-process per decision 004 §2,
helper-engine licences UNKNOWN) is an external CLI candidate for
hard-surface props. No code is written for it in this slice: adoption
is deferred until Phase-1 metrics (real asset-job volume, generation
failure/rejection rates, and where hard-surface props actually fail)
justify evaluating it. Revisit with those numbers; any future use
stays external-process only with its own licence audit.

**Proven vs blocked.** Proven headlessly (`test/blender.test.ts`, fake
Blender MCP stdio server spawned for real + scripted fake Open Cloud
transport): happy path completes with an inserted asset reference;
pending→approved polling completes without re-upload; moderation
rejection and triangle-limit failures surface actionable diagnostics;
`read_only` denies generation before the sidecar is touched and
`approve_edits` upload-denial creates no asset; a missing sidecar
binary is a prompt `BLENDER_SIDECAR_MISSING` diagnostic; cancel stops
polling; the HTTP endpoints work over loopback. **Blocked/unobserved**
(no Studio/Blender/Open Cloud account on this machine): the live
`open_cloud_invoke` argument/return schemas, the real upstream Blender
MCP tool names/shapes (configurable via env; defaults assumed), real
moderation timing, and in-Studio insertion/scale fixes.

**Guesses (unverified against live services):** `open_cloud_invoke`
`{operation:"upload_model"|"get_asset_status", ...}` argument names and
all result parsing (deliberately tolerant: structured fields, JSON
text, plain text) mirror the documented import workflow, not observed
wire schemas; the default triangle limit (20000, `triangleLimit`
option) is a placeholder for the current official 3D-import limit —
research names the check, not the number. Confirm both against live
Studio; fixes are localised to `src/assets/openCloud.ts` /
`src/blender/sidecar.ts`.

## Test fixture

`test/stubMcp.ts` is a newline-delimited JSON-RPC MCP server on stdio that
the tests spawn as a stand-in for `StudioMCP`. Env controls:
`STUB_MCP_SESSIONS` (JSON array for `list_roblox_studios`, default two stub
sessions), `STUB_MCP_MODE=exit` (die immediately, like a broken/stale
helper), `STUB_MCP_PLAYTEST_FAIL=1` (console reports a playtest error
until a `multi_edit` lands), `STUB_MCP_PLAYTEST_ALWAYS_FAIL=1` (never
recovers — fix-loop exhaustion tests). Playtest tools
(`start_stop_play`, `get_console_output`, `screen_capture`,
`character_navigation`, input tools) are in its `tools/list`.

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

Issue #4 additions (2026-12-11):

13. **Playtest reuses the gate and the chat seam; it forks neither.**
    Start/stop are ordinary write-class `start_stop_play` calls
    through the shared `ApprovalGate`; evidence is recorded on the
    playtest session and reaches the provider as prompt text;
    fixes run through `runChatTurn`. Verdicts `PASS` / `EXHAUSTED`
    / `ERROR` / `STOPPED` are distinct so cap exhaustion can never
    masquerade as (or hide) a harness failure.

## Proven vs blocked

**Proven** (`npm test`, 23/23, `node:test` vs the stub fixture; 7 from #2 + 9 from #3 + 7 new from #4):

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
- Playtest session control vs the stub: `start_stop_play` →
  `get_console_output` + `screen_capture` evidence (console lines,
  image payload, prompt-ready text attached to the session) →
  stop; `read_only` denies start (`TOOL_WRITE_DENIED_READ_ONLY`,
  executor untouched); unknown `studio_id` →
  `UNKNOWN_STUDIO_ID` before gate/executor.
- Bounded fix loop vs the stub: failing console → one approved
  `multi_edit` fix iteration (evidence in the fix prompt) →
  passing re-test (`PASS`, 1 fix used); always-failing console
  with cap 2 → `EXHAUSTED` (≠ `ERROR`), 2 fixes used, 3 runs,
  `PLAYTEST_FIX_LOOP_EXHAUSTED` diagnostic.
- HTTP playtest endpoints: start → evidence → status → stop in
  `full_auto`; unknown studio `404 UNKNOWN_STUDIO_ID`; `read_only`
  start `403 TOOL_WRITE_DENIED_READ_ONLY`.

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
- **Live playtest demo is BLOCKED, not claimed.** Issue #4's
  real-place criterion (prompt → playtest → screenshot/log → fix →
  passing re-test by eye in Studio) needs Studio on this Mac
  (absent; see above). The loop is stub-proven headlessly only;
  the `is_start` / `capture_id` argument shapes remain guesses
  (see "Playtest loop (issue #4)" → Guesses). This PR uses
  `Refs #4`, not `Closes`.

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
