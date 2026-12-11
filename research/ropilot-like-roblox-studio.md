# Building a Ropilot-like Roblox Studio with BYO AI — madblox research

> Snapshot date: 2026-12-10. Every factual claim below cites a primary source (official docs,
> first-party site/README/source/licence). Marketing/performance claims by a vendor about itself
> are marked **[vendor claim]** and were not independently verified. Anything not found in a
> primary source is marked **[UNKNOWN]** rather than guessed. GitHub stars/forks/licences were
> read from the GitHub API on the snapshot date.

## 1. Executive summary: feasible? Recommended move

**Yes — feasible, and the hard part got much easier recently.** Roblox now ships an official
Studio MCP server, so a third-party product no longer needs its own Studio plugin to read the
place, edit scripts, run playtests, capture screenshots, simulate input, generate assets and
call Open Cloud [1][2]. The recommended move for madblox:

1. **Build a local-first desktop companion, not a web editor and not a plugin.** A local app
   (Electron/Tauri-class) that brokers the official Studio MCP server to the user's own AI
   client/subscription. This is the architecture already proven open-source by BloxBot (MIT),
   which wraps Studio's official MCP, bundles OpenCode, and adds Explorer/drag-selection UX
   with no Studio plugin to install [3][4].
2. **Use MCP as the seam; do not build a rival transport.** Official MCP is `stdio`, local-process,
   quick-connects to Claude Code, Codex CLI, Cursor, VS Code and others, and addresses multiple
   Studio instances by `studio_id` [1]. A broker that re-exposes it (as BloxBot's
   `StudioMcpBroker` does: stdio client → streamable-HTTP server on loopback) is a legitimate,
   reusable pattern [3].
3. **Sell the loop, not the model:** read game → write code/UI → playtest in Studio → screenshot/
   input-sim → fix → rerun → save/publish. That loop is exactly Ropilot's marketed surface [5]
   and is now implementable with official tools (`script_read`, `multi_edit`, `execute_luau`,
   `start_stop_play`, `screen_capture`, `user_keyboard_input`, `character_navigation`) [1].
4. **Treat Blender as an optional sidecar via MCP, reusing — not forking — an existing server.**
   `ahujasid/mcp-for-blender` (GPL-3.0, most mature) or MifBlender (split licence, see §3) can be
   called as-is; BloxBot already pins/downloads Blender + `uv` and configures a Blender MCP
   server from inside its app [3][6][7]. Headless engines like Sculta are a later optimisation,
   not an MVP dependency [8].
5. **Ship skills + a Rojo-native project template as the "Development Kit",** reusing MIT/Apache
   skill packs (EL4CTEO/roblox-skills, gamedev-skills) under their licences, and **avoid copying**
   non-selling/custom-licence (SyphoDev) or source-available (MifBlender server) or GPL/AGPL
   code (sculta, Roqer, ahujasid) into a closed product without a licence decision [9][10][11].

The main risks are not technical: provider terms for routing a personal Claude/Codex subscription
through a third-party app **[UNKNOWN — see §7]**, long-session context/compaction, and the sheer
surface of "fully-featured studio" (Ropilot also ships thumbnails, bundled inference credits and
community/social proof) [5].

## 2. Ropilot: observed surface

All claims in this section are from Ropilot's own homepage, https://ropilot.ai/ — treat as
**[vendor claim]** unless noted [5].

- **Product shape:** "Ropilot Studio" is a desktop app bundling a Studio plugin; it reads the
  game tree, writes scripts/UI, playtests inside Studio, fixes and reruns, then ships to the
  place [5]. This predates/rivals the official-MCP route: integration is a *lightweight Studio
  plugin paired with the desktop app*, not (as far as the page states) the official MCP server [5].
  **[UNKNOWN]** whether current Ropilot also supports official MCP underneath — not stated on the page.
- **Blender built in:** "Ropilot Studio installs Blender and drives it for you"; one prompt models
  and animates in Blender, imports into Studio, plus Blender-rendered icons uploaded to Roblox [5].
- **Playtest loop:** input simulation + screenshot capture; example traces show "Start playtest ·
  Click BuyButton · Expected 90 coins, got 100 · Fix CoinService.spend" and a claimed 90-second
  menu-system build [5].
- **BYO agent + hosted credits both:** "Already pay for Claude or ChatGPT? Sign in with your
  existing plan … at a flat monthly rate", *and* "Ropilot Credits include the AI — nothing else to
  buy … optionally connect your own plan instead" [5]. Model lineup marketed: Claude Opus 5.5,
  GPT-6 Astra, GPT-6.1 Sol, GPT-6 Luna, Claude Fable 5.1, Sonnet 5, "Ropilot Blaze" [5].
- **Pricing (homepage FAQ):** free starter credits, no card; "Ropilot Plus is $20/month, or
  one-time packs from $8"; thumbnails: first four free, Plus includes 80/month [5].
- **Platforms:** Windows, macOS, Linux; "A PC with Roblox Studio" [5].
- **Data handling claim:** prompts/game context go to AI inference partners, kept while account
  active, deleted within 30 days of closure; links to a safety page [5][12].
- **Social proof (unverified here):** testimonials, a claimed 1,330,000-CCU game, $100k valuation,
  YouTube demos [5]. **[UNKNOWN]** — no primary corroboration was sought for these.

**Gap madblox can exploit:** Ropilot's value is the *bundled credits + frontier models + Blender
pipelining* [5]; a BYO-subscription product inverts that (user's Claude Code/Codex plan is the
engine) — exactly the positioning of Roqer and BloxBot (§3) — and avoids per-token inference cost
and margin risk, at the cost of setup friction Ropilot removes.

## 3. Each listed resource

Stars/forks/issues/pushed-at from GitHub API, snapshot 2026-12-10. Licence = repo `LICENSE*`
file read directly, not just the API SPDX tag where they differ (flagged).

### 3.1 SyphoDev-yt/roblox-ai-skills — skill pack (18 skills + 7 agents)

- **What:** "Free Roblox AI skills for Claude Code (also Codex, Cursor, Gemini CLI): 18 agent
  skills" covering idea→launch: Luau, UI, maps, 3D, VFX, SFX, animation, cutscenes, analytics;
  installed via `npx skills add …` or manual copy to `~/.claude/skills` [13]. Requires Claude Code
  + Roblox Studio with official MCP enabled, Python 3.11+; code work wants Rojo/Wally/Lune/
  Selene/StyLua; 3D wants Blender 4.x [13].
- **Maturity:** 315 stars, 46 forks, 1 open issue; pushed 2026-12-10; created 2026-10-07 [14].
  Active, small. Very large file tree (500+ files listed by the API fetcher) with per-skill
  scripts (e.g. `studio_mcp.py`, `push_rojo_build.py`, `push_place.py`, `validate.py`) [13].
- **Licence: custom "free licence", NOT OSI.** "You may use these skills, and anything you make
  with them, in your own projects, including commercial Roblox games… You may not sell these
  skills, or a modified copy of them, or put them in a paid bundle. If you share them for free,
  link back to the SyphoDev YouTube channel" [15]. GitHub API reports `NOASSERTION` [14].
- **Reusable:** *ideas/structure* (orchestrator + parallel asset agents, `LOCAL.md` personalisation,
  no-Studio gates: build/tests/types/lint) [13]. **Do not embed/copy** into a paid madblox bundle
  without permission — the licence forbids paid bundles [15].
- **Gaps:** no Studio-driving code of its own — it assumes your agent + official MCP [13];
  Kaggle GPU route explicitly removed for ToS reasons (noted in README) [13].

### 3.2 mifsopo1/MifBlender — Blender MCP server + add-on (741 typed tools)

- **What:** "Free Blender MCP server and add-on: 741 typed tools for AI-assisted 3D modeling,
  sculpting, rigging, animation and rendering in a running Blender 3.6–5.3" [16]. Design claims:
  checked-before-run, read-back-after, one-call-one-undo, renders returned as images [16].
  Localhost-only (default port 8792), token generated by setup, `run_python` on by default and
  disable-able [16].
- **Maturity:** 321 stars, 32 forks, 2 issues; pushed 2026-12-09; created 2026-11-09 [14].
  Windows-tested; macOS contributor-tested (Apple Silicon, Blender 5.3, partial suites);
  Linux community-tested [16].
- **Licence: SPLIT — read carefully.** Add-on = MIT. MCP server/launcher/setup = custom
  source-available licence: free for any use incl. commercial, you may modify for your own use,
  but "You may not sell or sublicense the Server… may share it only unchanged…and may not publish
  a changed copy" except a fork to propose changes upstream [17]. Book = CC BY-NC-ND 4.0 [16][17].
  GitHub API: `NOASSERTION` [14].
- **Reusable (safe):** call it as an external MCP server (the intended use) [16]; study its
  safety patterns (token, loopback, typed-tool validation, lean tool-pack loading `find_tools`/
  `mif_call`/`run_python`) [16]. **Not reusable:** redistributing a modified server inside madblox [17].
- **Roblox relevance:** README mentions export checks for "Unreal, Unity or Roblox" and a
  pointer to sister product MifBridge [16] — the Roblox-specific export path was **[UNKNOWN]** in
  the portions read; verify before relying on it vs. generic FBX/GLB upload (§4).

### 3.3 ahujasid/mcp-for-blender — the incumbent Blender MCP (GPL-3.0)

- **What:** "Community plugin to control Blender 3D with any LLM of your choice. Not affiliated
  with the official Blender Foundation" [6]. One-command setup (`uvx mcp-for-blender setup`)
  finds/auto-configures Claude Desktop/Code, Codex, Cursor, VS Code, Windsurf, OpenCode,
  Antigravity; installs+enables the Blender add-on [6]. Ships guides (`bpy.md`, `rigging.md`,
  `retopology.md`, …) and tests including security tests for generation/Hunyuan/image input [6].
- **Maturity:** by far the most adopted: 38,271 stars, 3,542 forks, 68 open issues; pushed
  2026-12-08; created 2025-03-07 [14]. Also `LICENSE-MIT` exists alongside `LICENSE` (GPL-3.0)
  in the tree [6] — **[UNKNOWN]** which parts the MIT file covers without a full audit; the repo
  badge/API say GPL-3.0 [6][14].
- **Licence consequence:** GPL-3.0 copyleft — fine to *use as a separate MCP server process*
  (arm's-length), problematic to *link/copy into* a proprietary madblox binary [18].
- **Reusable:** as an external server madblox launches/configures (BloxBot pattern: pin version,
  port 9877, `uv` lock) [3]. **Gaps vs MifBlender:** fewer typed/safety features described;
  arbitrary-Python execution is the core capability (animate-roblox-characters warns: localhost,
  `DISABLE_TELEMETRY=true`, remote asset integrations off) [19][20].

### 3.4 wrong-nebula/sculta — headless Rust modelling engine (GPL-3.0)

- **What:** "~1.7 MB native / ~0.8 MB WASM pure-Rust headless 3D polyhedral modeling engine built
  for AI agents — CLI, WASM, and MCP server" with declarative `Sculta-Pipe`, semantic selectors,
  manifold CSG, GLB/OBJ/STL/STEP/3MF import-export, zero-GPU renders, 4 MCP tools claimed at
  ~900-token schema budget [8].
- **Maturity:** 17,675 stars, 1,416 forks, 242 open issues; pushed 2026-12-10; created 2026-12-02
  [14] — extremely new repo, very high attention; treat longevity as **[UNKNOWN]**.
  Benchmarks in README (77–89× faster than headless Blender, 95.5–100% pass rates) are
  **[vendor claim]** from its own `bench/` suite [8].
- **Licence:** GPL-3.0 [8][18]; plus linked helper engines (Hullyeah, BoneDry, Jolteon) under
  their own repos/licences **[UNKNOWN]** from this read.
- **Reusable:** as a *separate process/CLI* for hard-surface props (flanges, enclosures, vehicles
  bodies) without installing Blender — attractive for cloud/CI asset generation since it runs in
  WASM/serverless per README [8]. **Gaps for Roblox:** organic/character work, rigging/animation
  and texturing are not its centre (goal-planner delegates to other engines) [8]; GLB→Roblox
  upload still needs Open Cloud/official `insert_asset` steps (§4) and triangle/moderation limits
  apply [2]. GPL-3.0 again bars embedding in closed binaries [18].

### 3.5 dillydog580/animate-roblox-characters — animation skill (MIT, small)

- **What:** Codex/Claude skill for stylised R6/R15 animation in Blender on *authentic premade*
  rigs: pose planning, keyframing, audited loops/foot-lock, `.rbxanim`/FBX export, verified GIF
  preview rendered from final frames (not screen recording) [19]. Requires an already-open
  interactive Blender GUI + a Blender MCP that can execute arbitrary Python; refuses background
  Blender [19].
- **Maturity:** 70 stars, 7 forks, 1 issue; pushed 2026-07-15 **[stale vs neighbours]**;
  created 2026-07-12 [14]. CI present (`validate.yml`) [19].
- **Licence:** repo-authored code MIT; bundled Cautioned extension stays GPL-3.0-or-later [19].
  The mandatory R6 rig binary is *not* redistributed (author stated no redistribution licence;
  fetched at install with pinned hashes) [19] — a model for handling third-party rigs.
- **Reusable:** the workflow/audits and skill text (MIT) [19]; pattern transfers to madblox's
  animation slice. **Gaps:** single-skill scope; Blender-GUI-bound (not headless) [19].

### 3.6 gamedev-skills/awesome-gamedev-agent-skills — cross-engine skill library (Apache-2.0)

- **What:** 79 skills + router across 12 engines incl. Roblox; `npx skills add …`; skills load
  natively in Claude Code/Cursor/Codex/Gemini CLI/Copilot etc.; claims examples run on real
  toolchains for 10/12 engines and 98.7% correct routing over 366 blind prompts **[vendor
  claim]** [10]. Roblox slice (from tree): `roblox-luau`, `roblox-datastores`, `roblox-networking`,
  `roblox-physics`, `roblox-simulator-economy`, `roblox-studio-workflow`, `roblox-ui`,
  `roblox-characters` under `skills/other-engines/` [10].
- **Maturity:** 14,452 stars, 1,526 forks, 17 issues; pushed 2026-12-07; created 2026-06-24 [14].
- **Licence:** Apache-2.0 [10][14] — the cleanest large pack to vendor/adapt (keep NOTICE).
- **Reusable:** router/framing + Roblox skills as madblox's bundled knowledge layer [10].
  **Gaps:** multi-engine breadth means Roblox depth per skill is thinner than EL4CTEO (§3.9);
  version-pinned claims are the project's own evals [10].

### 3.7 genex-games/genex-desktop — multi-engine desktop app (MIT) ★ closest commercial analogue

- **What:** "Open-source desktop app for AI-native game dev. Build in Unreal Engine, Unity,
  Godot, Roblox or Three.js with any AI, including local models" [21]. Any-AI list: Claude Code,
  Codex (ChatGPT), Antigravity, Cursor, Grok, OpenCode, OpenRouter, or local Ollama/LM Studio/
  llama.cpp; multi-agent (main/workers/reviewers); built-in Genex Tools (Blender, Tripo, Meshy,
  Uthana, ElevenLabs, fal) behind one CLI + hosted MCP `https://mcp.genex.games/mcp`, one credit
  balance [21]. Plugin system: scaffold local plugin → load in app → publish GitHub release →
  PR to marketplace repo [21].
- **Maturity:** 942 stars, 119 forks, **96 open issues**; pushed 2026-12-10; created 2026-10-02;
  self-described "early: expect rough edges"; Windows preview unsigned [21][14]. Electron/
  TypeScript, Node 24 to build [21].
- **Licence:** MIT [21][14] — architecturally the most copyable *reference* (read ideas/code
  freely, keep licence) among full apps.
- **Roblox depth: [UNKNOWN] from README-level read.** Its product-overview doc says it targets
  "Unreal, Roblox Studio or other engines' projects" as real local projects [22], but how deep
  the Roblox bridge goes (official MCP? own plugin? Rojo?) was not verified in this pass — treat
  as the first due-diligence item before modelling madblox on it.
- **Lesson:** Genex monetises *tools/credits* while BYO coding agents drive — a hybrid of the
  Ropilot (hosted credits) and Roqer/BloxBot (pure BYO) models [21][23][3].

### 3.8 paralov/app-bloxbot-ai (BloxBot) — desktop app on official MCP (MIT) ★ best template

- **What:** "free, open-source desktop app that connects AI models to Roblox Studio… It uses
  Studio's official MCP server, so there's no plugin to install" [3]. Features: any model (free
  models, own API key, or OAuth; Claude plan via own Claude Code login "at your own risk"),
  Explorer for very large places with hand-editing of properties/attributes/tags + drag-into-chat,
  persistent instructions, completion notifications [3]. Built on OpenCode for the agent loop [3].
- **Architecture (from source):** Electron main process; `StudioMcpBroker.ts` spawns Studio's
  `StudioMCP` helper over stdio and re-exposes tools over streamable HTTP on loopback with
  session handling [3]; `OpenCode.ts` manages a pinned OpenCode binary/server with auth token
  and startup-error capture [3]; `BlenderTools.ts` pins Blender 5.2.3 + uv 0.13.2 + MCP 1.0.3
  with SHA-256-pinned downloads, free-space checks (~1.1 GB), stall retries [3];
  `ModelUpload.ts` uploads FBX/GLB ≤20 MB via `open_cloud_invoke`, polling moderation
  (10 s × 18) and refusing re-upload-to-bypass [3].
- **Maturity:** 192 stars, 34 forks, 17 issues; pushed 2026-11-08; created 2026-02-09 [14].
  Releases for macOS (Apple Silicon), Windows, Debian/Ubuntu; SmartScreen warning noted [3].
- **Licence:** MIT [3][14] — forkable. **This is the single best starting architecture for madblox.**
- **Gaps vs Ropilot:** no bundled frontier credits (BYO/free models only) [3][5]; Blender support
  exists but is not the marketed hero flow [3].

### 3.9 EL4CTEO/roblox-skills — 23 Roblox Agent Skills (MIT) ★ best knowledge pack

- **What:** "23 Agent Skills that keep AI-written Roblox code current, secure and correct" for
  Claude Code/Codex/Cursor/OpenCode/Gemini CLI/Copilot + Roblox Studio Assistant (zip import) [9].
  Claims API-checked against Studio 0.748 (Nov 2026), CI type-checks every Luau example in
  strict mode with the new type solver, weekly deprecated-API flagging **[vendor claim]** [9].
  Recommended pairing: connect agent to Studio MCP (`roblox-studio-mcp` skill) to playtest [9].
- **Maturity:** 222 stars, 21 forks, 0 open issues; pushed 2026-12-01; created 2026-09-28 [14].
  Install via Claude plugin marketplace, `npx skills add`, shell/PowerShell installers, or npm
  `roblox-skills` [9].
- **Licence:** MIT [9][14] — vendoring/adapting into madblox is licence-clean (keep notice).
- **Reusable:** the whole pack as madblox's bundled Roblox knowledge; its `validate.py` CI
  pattern for keeping skills current as Roblox APIs move [9]. **Gaps:** skills only — no app/transport [9].

### 3.10 S4US/Roqer — BYO-subscription Studio agent (AGPL-3.0) ★ closest BYO analogue

- **What:** "An open-source AI agent for Roblox Studio… using the ChatGPT or Claude subscription
  you already have" [23]. Model front-ends: ChatGPT via Codex app, Claude via Claude Code,
  Gemini via Antigravity CLI, or any OpenAI/Anthropic-compatible endpoint incl. local [23].
  Features: reads/edits instances+scripts with stale-read refusal (won't overwrite your edit),
  diffs, Read-only→Full-auto modes, selection-aware prompts ("make this open when touched"),
  solo + multi-client playtests with screenshots/profiling, Creator Store search/insert,
  Open Cloud uploads with your key, Rojo-linked edits landing in `git diff`, extra user MCP
  servers with per-tool risk approval, local-only chats (no Roqer account/server) [23].
  Optional Blender modelling with preview-render checks + UI-icon rendering; generated textures
  measured (sharpness/brightness/ring-evenness/seam checks) then uploaded; R15 animation
  generation with in-chat 3D playback and publish-as-owner [23].
- **Architecture divergence:** Roqer "installs its Studio plugin when it starts" and its MCP
  server is a **standalone fork** (`chrrxs/robloxstudio-mcp`) usable from Claude Code/Codex/
  Cursor without Roqer [23] — i.e. own plugin transport, *not* the official Studio MCP. Older
  (≤0.1.6) releases were MIT; current is AGPL-3.0-or-later with a LibMP additional permission [23][24].
- **Maturity:** 229 stars, 33 forks, 17 issues; pushed 2026-11-29; created 2026-09-25 [14].
  Windows + Linux/Vinegar; **macOS untested** (roadmap item) [23] — material gap if madblox targets Mac.
- **Licence consequence:** AGPL-3.0-or-later — studying/running it is fine; copying code into a
  closed/network-service madblox triggers copyleft duties [24]. Prefer BloxBot (MIT) as code base,
  Roqer as feature checklist [3][23].

## 4. Official Roblox MCP + toolchain landscape

### 4.1 Studio MCP server (official, built into Studio) [1]

- Runs as a **local process** speaking MCP over **`stdio`**; latest Studio + any MCP client
  required; enable via Assistant → Manage MCP Servers → "Enable Studio as MCP server" [1].
- Quick-connect clients: Antigravity, Codex CLI, Claude Code, Claude Desktop, Cursor, Gemini CLI,
  VS Code; otherwise JSON config (`%LOCALAPPDATA%\Roblox\mcp.bat` on Windows,
  `/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP` on macOS) or CLI command [1].
- **Tool surface (the Ropilot loop is already here):**
  - Scripts: `script_read`, `multi_edit`, `script_search` (≤10), `script_grep` (≤50) [1].
  - Exploration: `search_game_tree`, `inspect_instance`, `list_roblox_studios`; every call takes
    `studio_id`; multi-instance/multi-agent supported [1].
  - Execution/playtest: `execute_luau` (Edit/Client/Server), `get_studio_state`,
    `start_stop_play`, `get_console_output`, `screen_capture` (video during playtest only when
    stills can't show the issue), `character_navigation`, `user_keyboard_input`,
    `user_mouse_input`, `subagent` (`explore`/`playtest` types) [1].
  - Generation/assets: `generate_animation` (R15, ≤10 s; R6→R15), `generate_mesh`,
    `generate_material`, `generate_procedural_model` (+`wait_job_finished`), `generate_avatar`,
    `search_asset`, `insert_asset`, `upload_image`, `store_image` [1].
  - Places: `list_place`, `open_place`, `save_place` (never publishes), `close_place` [1].
  - Docs/feedback: `http_get` (allow-listed Roblox docs only), `skill`, `submit_feedback` [1].
- **Trust warning (official):** "MCP clients can read and modify content in any place you can
  open in Studio, not only the place you have open. Only connect clients you trust" [1] —
  madblox must surface per-instance targeting and approvals in UX (Roqer's mode/diff UX is the
  reference) [23].

### 4.2 Open Cloud through MCP — no API key pasted [2]

- `open_cloud_invoke` lets the MCP client call Open Cloud (asset upload, dev products, game
  passes, settings, analytics…) **without an API key**; Studio holds credentials, client never
  sees them, and only the user can grant scopes [2].
- Per-person, per-game permissions (Safe/Balanced/Full/Custom), approved upload folders,
  DataStore/MemoryStore gating, HTTP domain allow-list; requires a place in a *published* game
  and manage permission [2]. Some scopes are non-grantable (e.g. `universe-datastores.control:*`)
  — Creator Dashboard/API key fallback [2].
- Official 3D-import skill workflow: triangle-limit check → upload → **wait for moderation** →
  insert → fix scale/rotation/textures → ground/clearance placement; uploads are permanent
  owner/group assets, not deletable via Open Cloud [2]. BloxBot's `ModelUpload.ts` implements
  exactly this poll-don't-retry pattern [3].

### 4.3 Plugin API (the pre-MCP integration point) [25]

Plugins are Luau `Script`s run in Studio with toolbar buttons, `Selection`, and
`ChangeHistoryService` undo recording (`TryBeginRecording`/`FinishRecording`); distributable
free or for USD via Creator Store [25]. Ropilot uses this route (desktop app + plugin) [5];
Roqer too (self-installed plugin + forked MCP) [23]. **For new work, prefer official MCP**:
no plugin install/review friction, multi-instance addressing built in [1][3] — reserve a thin
plugin only for things MCP can't do (e.g. rich in-Studio panels/widgets), if any are found.

### 4.4 Rojo / Rokit / Wally / StyLua — the filesystem toolchain [26][27][28][29]

- **Rojo** (MPL-2.0): syncs scripts/models between filesystem and Studio in real time, Git
  versioning, CLI package/deploy, `rojo syncback`, optional two-way sync via Studio plugin;
  full automatic conversion of existing games is limited/manual [26].
- **Rokit** (MIT): toolchain manager ("next-generation", fast installs, Foreman/Aftman drop-in
  compat) — `rokit init/add/install/update` [27]. Stats: 544 stars, MIT, pushed 2026-09-27 [14].
- **Wally** (MPL-2.0): Cargo/npm-style package manager (`wally.toml`, `wally.lock`, registries,
  server/shared realms); Rokit is the recommended installer [29]. Stats: 530 stars, MPL-2.0,
  pushed 2026-10-12 [14].
- **StyLua** (MPL-2.0): deterministic Luau formatter following the Roblox Lua Style Guide,
  `--check`/`--verify`, LSP mode [28]. Stats: 2,372 stars, pushed 2026-12-07 [14].
- **Why it matters for madblox:** Rojo projects are the diff-able, agent-friendly source of truth
  (Roqer writes Studio edits back to project files so they show in `git diff`) [23]; SyphoDev's
  pack uses Rojo+Knit with no-Studio gates (build/test/types/lint) before touching Studio [13];
  EL4CTEO's pack CI type-checks Luau examples strict-mode [9]. A madblox "Dev Kit" should
  scaffold Rokit-pinned Rojo/Wally/StyLua from day one [26][27][28][29].

### 4.5 How BYO subscription actually works (the seam)

- MCP carries **tools**, not model credentials. The *client* (Claude Code, Codex CLI, Cursor…)
  holds the user's subscription/API key and calls Studio MCP tools [1]. Hence "BYO" = either
  (a) **spawn the user's installed agent CLI** (Roqer: Codex app/Claude Code/Antigravity CLI;
  BloxBot: own Claude Code login "at your own risk", or free models/API keys/OAuth via bundled
  OpenCode) [23][3], or (b) **be the MCP client yourself** with provider APIs/keys (Roqer also
  supports any OpenAI/Anthropic-compatible endpoint incl. local) [23].
- BloxBot's phrasing is the caution flag: Claude-plan-through-third-party is offered **"at your
  own risk"** [3]. Whether Anthropic/OpenAI subscription terms permit routing through a
  third-party desktop app is **[UNKNOWN]** here — no primary provider-terms source was in scope;
  this is a gating legal/product question (§7), not an engineering blocker.
- **Local vs cloud is forced:** Studio MCP is a local stdio process attached to an open Studio
  session on the user's machine [1]; Blender MCPs are likewise local add-ons [6][16]. A purely
  hosted product cannot drive the user's Studio — at most it can host inference/credits and
  still needs a local companion (Ropilot's desktop app is exactly that) [5].

## 5. Architecture options for madblox

| | A. Local companion + official-MCP broker (recommended) | B. Web editor | C. Plugin-first (Ropilot/Roqer style) |
|---|---|---|---|
| Shape | Electron/Tauri app; spawns `StudioMCP` (stdio), brokers to loopback HTTP; hosts/drives Claude Code/Codex/OpenCode; Rojo project on disk; optional Blender MCP sidecar [1][3] | Browser IDE syncing a Rojo repo; no open-Studio control | Luau plugin in Studio + desktop/cloud backend sending plugin commands [5][23] |
| Proves | Fastest to MVP: official tools cover read/edit/playtest/screenshot/input/assets/publish-save [1][2]; BloxBot (MIT) is a working template [3]; BYO subscription natural [1][3][23] | Zero install beyond browser; collab/versioning easy | Deepest in-Studio UX (panels, selection, undo via `ChangeHistoryService`) [25] |
| Costs/risks | Desktop packaging/signing (cf. Genex unsigned-Windows caveat [21], BloxBot SmartScreen [3]); must handle Studio-not-running, multiple `studio_id`s, helper-missing-after-update (BloxBot enumerates these failures) [3] | Cannot open/drive user's Studio session or local files/Blender — fails the core loop [1][16]; effectively a different product (repo editor + CI) | Plugin install/update/review friction; own transport to maintain vs official MCP superseding it [1][25]; Roqer's macOS gap shows platform cost [23] |
| Licence fit | MIT base (BloxBot/Genex code, EL4CTEO/gamedev skills) [3][9][10][21]; Blender/sculta only as external processes (GPL/source-available respected) [6][8][17] | Clean | Plugin code is Luau — fine — but backend/tooling temptations toward Roqer (AGPL) code [24] |

**TOS/policy constraints (sourced, narrow):** the official docs present connecting external MCP
clients (Claude Code, Codex, Cursor…) as a supported workflow, with the trust warning above [1];
Open Cloud via MCP is permission-scoped per user/game and officially warns some scopes can spend
Robux/publish/affect players [2]; plugins may be sold via Creator Store for USD [25]. **No
primary Roblox source prohibiting a BYO-AI companion app was found in scope** — but that is
*absence of evidence*: Roblox Terms/Creator policies were not exhaustively audited here, and
in-game (runtime) generative AI carries separate moderation/rating/disclosure duties [30]
(distinct from dev-time tooling). Treat TOS clearance as an open verification task (§7), not a given.

**Blender transfer analysis:** what transfers from Blender MCP world — local add-on + token +
typed tools + read-back verification + loopback-only (MifBlender [16], ahujasid [6]) — is already
the Studio MCP shape [1]. What does *not* transfer: Blender is scriptable Python (`bpy`) with
arbitrary code exec as the feature [19][20]; Studio's surface is DataModel instances/Luau with
capability/permission gating [1][2]. Budget accordingly: asset *generation* is solved-ish
(official `generate_*` + Blender sidecars) [1][6]; asset *import* still hits triangle limits,
moderation waits and permanent-asset rules [2][3].

## 6. Recommended phased plan (dependency order)

**Phase 0 — Decisions & spikes (days).** Licence policy (MIT-only vendoring; GPL/AGPL/
source-available/custom = external-process or reference-only) [3][9][15][17][24]; provider-terms
check for subscription routing (§7); spike: connect Claude Code + Codex to official Studio MCP
via quick-connect and run the §4.1 loop on a sample place [1].

**Phase 1 — Companion MVP.** Electron/Tauri shell; `StudioMcpBroker`-pattern (stdio→loopback,
`studio_id` picker, helper-missing diagnostics) [3][1]; agent host with three provider modes:
user's Claude Code, user's Codex, API-key/local endpoint (Roqer/BloxBot modes) [23][3];
Explorer tree + selection-to-chat + diffs/approval modes (Read-only→Full-auto) [3][23];
bundled EL4CTEO skills (MIT) [9]. Exit: prompt→script/UI→playtest→screenshot→fix loop on a real place.

**Phase 2 — Dev Kit template.** `rokit`-pinned Rojo+Wally+StyLua scaffold, `rojo syncback`
onboarding for existing games, no-Studio CI gates (build/typecheck/lint) à la SyphoDev/EL4CTEO
patterns (reimplemented, MIT/Apache sources only) [26][27][28][29][13][9]; skills router
(gamedev-skills framing, Apache-2.0) [10].

**Phase 3 — Asset pipeline.** Blender sidecar: launch/configure ahujasid MCP as external process
(GPL-respecting) with pinned installer like BloxBot's [6][3]; GLB/FBX→Open Cloud upload with
moderation polling + official import checks [2][3]; animation slice using animate-roblox-characters'
MIT workflow (authentic rigs, GIF audits) without bundling its GPL extension/rig [19];
evaluate Sculta (external CLI) for hard-surface props only after Phase 1 metrics justify it [8].
MifBlender only as a user-installed alternative server (its server licence bars modified redistribution) [17].

**Phase 4 — Studio-grade extras.** Multi-client playtests + profiling (Roqer checklist) [23];
Open Cloud analytics/liveops skills [9][13]; thumbnails/icons only if demand proves out
(Ropilot monetises this; it is *not* core-loop) [5]; Genex-style tool-credit marketplace only
once BYO core retains users [21].

**Explicit non-goals for MVP:** web editor (Option B), own Studio plugin transport (Option C),
hosted inference credits (Ropilot parity is a pricing decision, not an architecture prerequisite) [1][5].

## 7. Open questions / unknowns needing a decision

1. **Provider terms:** may a third-party app drive the user's Claude/Codex *subscription* (vs API
   keys)? BloxBot ships it "at your own risk" [3]; no primary Anthropic/OpenAI terms were verified
   here — **[UNKNOWN, gating]**.
2. **Roblox policy audit:** TOS/Creator-policy position of a subscription-routing companion
   (official MCP support is documented [1][2]; exhaustive TOS clearance was not done) — **[UNKNOWN]**.
3. **Genex Roblox depth:** official MCP vs own bridge? Verify in its source/docs before copying
   architecture claims [21][22] — **[UNKNOWN]**.
4. **Ropilot internals:** official MCP underneath, or plugin-only forever? Pricing/credit margins?
   Page states plugin+desktop and Plus $20/mo [5] — current transport **[UNKNOWN]**.
5. **Platforms:** macOS-first (Roqer's untested-Mac gap [23] vs BloxBot/Genex Mac builds [3][21]);
   Linux/Vinegar worth it? **[decision]**
6. **Licence appetite:** any GPL/AGPL/source-available code acceptable if process-separated?
   (ahujasid/sculta GPL [6][8]; Roqer AGPL [24]; MifBlender server no-modified-redistribution [17];
   SyphoDev no-paid-bundle [15]) **[decision]**
7. **Monetisation:** BYO-only (Roqer/BloxBot), credits (Ropilot [5]), or tools marketplace
   (Genex [21])? Impacts support burden and provider-terms exposure. **[decision]**
8. **Long-session context:** compaction/memory strategy (SyphoDev `obsidian-brain` concept [13];
   Roqer roadmap admits provider-compaction gaps [23]) — productise or defer? **[decision]**

## 8. Source index (primary sources)

[1] Roblox Creator Hub — Connect to the Roblox Studio MCP server (tool table, stdio, quick-connect, `studio_id`):
https://create.roblox.com/docs/studio/mcp
[2] Roblox Creator Hub — Use Open Cloud with the Studio MCP server (`open_cloud_invoke`, permissions, import skill):
https://create.roblox.com/docs/studio/mcp-open-cloud
[3] BloxBot (paralov/app-bloxbot-ai) — README + `electron/services/StudioMcpBroker.ts`, `OpenCode.ts`, `BlenderTools.ts`, `ModelUpload.ts`:
https://github.com/paralov/app-bloxbot-ai
[4] BloxBot site (linked from README): https://bloxbot.ai (referenced; product claims taken from repo README [3])
[5] Ropilot homepage (product surface, Blender, BYO/credits, pricing FAQ):
https://ropilot.ai/
[6] ahujasid/mcp-for-blender — README, licence files, GPL-3.0:
https://github.com/ahujasid/mcp-for-blender
[7] MifBlender — README (741 tools, safety, platforms):
https://github.com/mifsopo1/MifBlender
[8] Sculta — README (engine, MCP, benchmarks [vendor claim], GPL-3.0):
https://github.com/wrong-nebula/sculta
[9] EL4CTEO/roblox-skills — README (23 skills, MIT, installers):
https://github.com/EL4CTEO/roblox-skills
[10] gamedev-skills/awesome-gamedev-agent-skills — README, `skills/other-engines/roblox-*`, Apache-2.0:
https://github.com/gamedev-skills/awesome-gamedev-agent-skills
[11] Licence files: SyphoDev `LICENSE.txt` [15], MifBlender server `LICENSE` [17], Roqer `NOTICE.md`/`LICENSE` [24] — see individual entries.
[12] Ropilot safety page (linked from homepage): https://ropilot.ai/is-ropilot-safe
[13] SyphoDev-yt/roblox-ai-skills — README (18 skills, requirements, orchestrator):
https://github.com/SyphoDev-yt/roblox-ai-skills
[14] GitHub REST API repo metadata (stars/forks/issues/created/pushed/licence) for every repo in §3–§4, e.g.:
https://api.github.com/repos/SyphoDev-yt/roblox-ai-skills
[15] SyphoDev custom free licence (`LICENSE.txt`): https://raw.githubusercontent.com/SyphoDev-yt/roblox-ai-skills/master/LICENSE.txt
[16] MifBlender README §Install/Connect/Settings (port 8792, token, lean packs, platform testing):
https://github.com/mifsopo1/MifBlender (README.md)
[17] MifBlender split licence (`LICENSE.txt` + mcp-server `LICENSE`):
https://raw.githubusercontent.com/mifsopo1/MifBlender/main/LICENSE.txt ;
https://raw.githubusercontent.com/mifsopo1/MifBlender/main/src/mifblender_mcp/mcp-server/LICENSE
[18] GPL-3.0 licence text (ahujasid/sculta `LICENSE`): https://github.com/ahujasid/mcp-for-blender/blob/main/LICENSE
[19] dillydog580/animate-roblox-characters — README (rigs, GUI requirement, MIT/GPL split):
https://github.com/dillydog580/animate-roblox-characters
[20] animate-roblox-characters requirements note on Blender MCP arbitrary-Python safety (in [19] README).
[21] Genex (genex-games/genex-desktop) — README (engines, any-AI, Genex Tools, plugin system, MIT):
https://github.com/genex-games/genex-desktop
[22] Genex product overview doc (`docs/agent/context.md`, via repo): https://github.com/genex-games/genex-desktop
[23] Roqer (S4US/Roqer) — README (BYO modes, features, plugin/MCP fork, platforms):
https://github.com/S4US/Roqer
[24] Roqer AGPL-3.0-or-later + LibMP permission (`NOTICE.md`, `LICENSE`): https://github.com/S4US/Roqer
[25] Roblox Creator Hub — Studio plugins (plugin API, ChangeHistoryService, Creator Store USD):
https://create.roblox.com/docs/studio/plugins
[26] Rojo — README (features, syncback, MPL-2.0): https://raw.githubusercontent.com/rojo-rbx/rojo/master/README.md ; docs: https://rojo.space/docs
[27] Rokit — README (toolchain manager): https://raw.githubusercontent.com/rojo-rbx/rokit/main/README.md
[28] StyLua — README (formatter, LSP): https://raw.githubusercontent.com/JohnnyMorganz/StyLua/main/README.md
[29] Wally — README (package manager, MPL-2.0): https://raw.githubusercontent.com/UpliftGames/wally/main/README.md
[30] Roblox Creator Hub — Games with Generative AI (runtime-AI duties, distinct from dev tooling):
https://create.roblox.com/docs/generative-AI

*Inaccessible/limited sources for this pass: Ropilot pricing/checkout pages behind login (homepage FAQ used [5][12]); full Genex Roblox bridge internals [22]; `LICENSE-MIT` scope in ahujasid/mcp-for-blender [6]; Anthropic/OpenAI subscription terms and exhaustive Roblox TOS (no primary source in scope — flagged **[UNKNOWN]** in §7). Rojo docs root returned 404 for one guessed URL; README used instead [26].*
