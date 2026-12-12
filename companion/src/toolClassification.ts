/**
 * Tool classification against the official Studio MCP taxonomy
 * (research/ropilot-like-roblox-studio.md §4.1, official docs:
 * https://create.roblox.com/docs/studio/mcp).
 *
 * Every `tools/call` the broker forwards is classified BEFORE the
 * approval gate sees it:
 *  - "read"  — observes Studio state; cannot mutate the place, the
 *              session, or anything outside it. Always allowed.
 *  - "write" — anything that can mutate the place/session, run code,
 *              drive playtest input, generate/insert/upload assets,
 *              save/open/close places, call Open Cloud, or produce an
 *              external side effect. Gated by the approval mode.
 *
 * Unknown tools default to "write" — the safest classification — so a
 * newly added or renamed Studio tool can never slip through as a read.
 * Publish-class operations (save_place, open_cloud_invoke, upload/store
 * asset tools) are write-class: no publish-adjacent tool is ever exposed
 * without write classification (and therefore approval gating).
 */

export type ToolClass = "read" | "write";

export interface ToolClassificationEntry {
  name: string;
  toolClass: ToolClass;
  /** Why this class (taxonomy bucket per research §4.1). */
  note: string;
}

export const TOOL_CLASSIFICATION: readonly ToolClassificationEntry[] = [
  // Exploration / scripts-read / execution-observe (§4.1): read-only.
  { name: "list_roblox_studios", toolClass: "read", note: "Exploration: list open Studio sessions." },
  { name: "get_studio_state", toolClass: "read", note: "Execution/playtest: observe session state." },
  { name: "search_game_tree", toolClass: "read", note: "Exploration: read the place tree." },
  { name: "inspect_instance", toolClass: "read", note: "Exploration: read one instance." },
  { name: "list_place", toolClass: "read", note: "Places: list/inspect places without opening." },
  { name: "script_read", toolClass: "read", note: "Scripts: read a script's source." },
  { name: "script_search", toolClass: "read", note: "Scripts: bounded search (≤10)." },
  { name: "script_grep", toolClass: "read", note: "Scripts: bounded grep (≤50)." },
  { name: "get_console_output", toolClass: "read", note: "Execution/playtest: read console output." },
  { name: "screen_capture", toolClass: "read", note: "Execution/playtest: capture a still/video frame." },
  { name: "http_get", toolClass: "read", note: "Docs: GET allow-listed Roblox docs only; no mutation." },
  { name: "search_asset", toolClass: "read", note: "Generation/assets: search the catalogue (read)." },
  { name: "wait_job_finished", toolClass: "read", note: "Generation/assets: poll a generation job." },
  { name: "skill", toolClass: "read", note: "Docs/feedback: fetch a bundled skill/doc." },

  // Everything below can mutate state, run code, spend, publish, or
  // otherwise cause a side effect: write-class, approval-gated.
  { name: "multi_edit", toolClass: "write", note: "Scripts: edits scripts in the place." },
  { name: "execute_luau", toolClass: "write", note: "Execution: runs Luau (Edit/Client/Server) — arbitrary code can mutate." },
  { name: "start_stop_play", toolClass: "write", note: "Execution/playtest: starts/stops a play session (mutates session state)." },
  { name: "character_navigation", toolClass: "write", note: "Execution/playtest: drives the character." },
  { name: "user_keyboard_input", toolClass: "write", note: "Execution/playtest: synthesizes keyboard input." },
  { name: "user_mouse_input", toolClass: "write", note: "Execution/playtest: synthesizes mouse input." },
  { name: "subagent", toolClass: "write", note: "Execution/playtest: delegates to a subagent whose type may act; safest class." },
  { name: "generate_animation", toolClass: "write", note: "Generation/assets: creates an animation asset." },
  { name: "generate_mesh", toolClass: "write", note: "Generation/assets: creates a mesh asset." },
  { name: "generate_material", toolClass: "write", note: "Generation/assets: creates a material asset." },
  { name: "generate_procedural_model", toolClass: "write", note: "Generation/assets: creates a model asset." },
  { name: "generate_avatar", toolClass: "write", note: "Generation/assets: creates an avatar asset." },
  { name: "insert_asset", toolClass: "write", note: "Generation/assets: inserts an asset into the place." },
  { name: "upload_image", toolClass: "write", note: "Generation/assets: uploads an image (permanent owner/group asset)." },
  { name: "store_image", toolClass: "write", note: "Generation/assets: stores an image (permanent owner/group asset)." },
  { name: "open_place", toolClass: "write", note: "Places: opens a place (changes the session's place)." },
  { name: "save_place", toolClass: "write", note: "Places: saves the place (never publishes, but persists mutations)." },
  { name: "close_place", toolClass: "write", note: "Places: closes the place (disrupts the session)." },
  { name: "submit_feedback", toolClass: "write", note: "Docs/feedback: sends data outside Studio (external side effect)." },
  { name: "open_cloud_invoke", toolClass: "write", note: "Open Cloud: publish/upload/spend-class operations via Studio-held scopes." },
  { name: "blender_generate_model", toolClass: "write", note: "Blender sidecar (#7): prompts the external Blender MCP server to generate a model file (local side effect + compute spend)." },
  { name: "blender_export_model", toolClass: "write", note: "Blender sidecar (#7): exports the generated model to GLB/FBX." },
  { name: "generate_asset", toolClass: "write", note: "Generation/assets (#7): generic asset generation entry point." },
  { name: "upload_model", toolClass: "write", note: "Open Cloud (#7): uploads a GLB/FBX model — permanent owner/group asset, publish-adjacent." },
  { name: "store_asset", toolClass: "write", note: "Generation/assets (#7): stores an asset (permanent owner/group asset)." },
  { name: "fetch_asset", toolClass: "write", note: "Generation/assets (#7): fetches/inserts an uploaded asset into the place (mutates the place)." },
  // Profiling candidates (#9): GUESS names — the official MCP docs
  // publish no dedicated profiling tool (fetched 2026-12-11). Listed
  // explicitly write-class (the safe unknown default made visible);
  // ProfilingController only calls one when tools/list advertises it.
  // Liveops (#9) has no tool of its own: every analytics operation
  // rides write-class open_cloud_invoke above, gated as such.
  { name: "get_microprofile_capture", toolClass: "write", note: "Profiling (#9, unverified candidate name): microprofile-style capture if a future helper advertises it — explicit write, gate decides." },
  { name: "get_profile_capture", toolClass: "write", note: "Profiling (#9, unverified candidate name): profile capture if advertised — explicit write." },
  { name: "microprofile_capture", toolClass: "write", note: "Profiling (#9, unverified candidate name): microprofile capture if advertised — explicit write." },
  { name: "get_script_profile", toolClass: "write", note: "Profiling (#9, unverified candidate name): script-profile capture if advertised — explicit write." },
];

const BY_NAME = new Map(TOOL_CLASSIFICATION.map((e) => [e.name, e.toolClass]));

/**
 * Classify a Studio MCP tool name. Only tools explicitly listed as
 * read above are read-class; EVERY other name (including tools Studio
 * may add later) defaults to write-class.
 */
export function classifyTool(name: string): ToolClass {
  return BY_NAME.get(name) ?? "write";
}

export function isReadTool(name: string): boolean {
  return classifyTool(name) === "read";
}

/** True when `name` is in the documented taxonomy at all. */
export function isKnownTool(name: string): boolean {
  return BY_NAME.has(name);
}
