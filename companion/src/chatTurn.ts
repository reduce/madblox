import type { ApprovalGate } from "./approvals";
import type { Diagnostic } from "./diagnostics";
import type { AgentProvider, ProposedToolCall } from "./providers";
import { routeSkillsForPrompt } from "./skills/index";
import type { LoadedSkill } from "./skills/discovery";
import { classifyTool, type ToolClass } from "./toolClassification";

/**
 * Headless chat turn loop (GUI-free, unit-tested against stubs):
 *
 *   prompt + Explorer selection context
 *     → provider proposes tool calls
 *     → classification + approval gate per call
 *     → execution via the injected executor (broker in production,
 *       stub-wrapping executor in tests)
 *     → per-step result/diff surfaced; denials are structured
 *       diagnostics and the executor is never invoked for them.
 *
 * Selection context is assembled ONLY from read-class tool calls
 * (`inspect_instance`, and `script_read` for script-looking refs),
 * performed through the same executor. One failing ref degrades to a
 * diagnostic, never a dropped turn.
 */

export type ToolExecutor = (toolName: string, args: Record<string, unknown>) => Promise<unknown>;

export interface ExplorerRef {
  /** Instance path/name as reported by search_game_tree (opaque ref). */
  ref: string;
  className?: string;
}

export interface SelectionContextEntry {
  ref: string;
  className?: string;
  /** Raw read-class results for this ref, keyed by tool name. */
  reads: Record<string, unknown>;
}

export interface SelectionContext {
  entries: SelectionContextEntry[];
  diagnostics: Diagnostic[];
  /** Prompt-ready text block assembled from the entries. */
  text: string;
}

function looksLikeScript(ref: ExplorerRef): boolean {
  return /script/i.test(ref.className ?? "") || /\.lua(u)?$/i.test(ref.ref);
}

function shortJson(value: unknown, limit = 1200): string {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    s = String(value);
  }
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/**
 * Assemble selection context via read-class calls through `executor`.
 * Never calls a write-class tool; refused reads become diagnostics.
 */
export async function assembleSelectionContext(
  selection: ExplorerRef[],
  executor: ToolExecutor,
  options: { studioId?: string } = {},
): Promise<SelectionContext> {
  const entries: SelectionContextEntry[] = [];
  const diagnostics: Diagnostic[] = [];
  const studioArgs = options.studioId ? { studio_id: options.studioId } : {};

  for (const ref of selection) {
    const reads: Record<string, unknown> = {};
    const calls: Array<[string, Record<string, unknown>]> = [
      ["inspect_instance", { ...studioArgs, path: ref.ref }],
    ];
    if (looksLikeScript(ref)) {
      calls.push(["script_read", { ...studioArgs, path: ref.ref }]);
    }
    for (const [toolName, args] of calls) {
      try {
        reads[toolName] = await executor(toolName, args);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        diagnostics.push({
          code: "SELECTION_CONTEXT_FAILED",
          severity: "warn",
          message: `Could not read Explorer selection "${ref.ref}" via ${toolName}: ${detail}`,
          hint: "The turn continues without this node's context; check the selected studio_id and that Studio is reachable.",
        });
      }
    }
    entries.push({ ref: ref.ref, ...(ref.className ? { className: ref.className } : {}), reads });
  }

  const lines: string[] = [];
  if (entries.length > 0) {
    lines.push("Explorer selection context:");
    for (const entry of entries) {
      lines.push(`- ${entry.ref}${entry.className ? ` (${entry.className})` : ""}`);
      for (const [toolName, result] of Object.entries(entry.reads)) {
        lines.push(`  ${toolName}: ${shortJson(result)}`);
      }
    }
  }
  return { entries, diagnostics, text: lines.join("\n") };
}

/** Best-effort reviewable diff/summary for a proposed call. */
export function summarizeDiff(toolName: string, args: Record<string, unknown>): string {
  const parts: string[] = [];
  const target = args.path ?? args.target ?? args.script ?? args.name;
  if (typeof target === "string") parts.push(`${toolName} ${target}`);
  else parts.push(toolName);

  const pushPair = (label: string, before: unknown, after: unknown) => {
    if (typeof before === "string" && before.length > 0) parts.push(`- ${label}: ${before.slice(0, 400)}`);
    if (typeof after === "string" && after.length > 0) parts.push(`+ ${label}: ${after.slice(0, 400)}`);
  };
  pushPair("old", args.oldText ?? args.old, args.newText ?? args.new);
  pushPair("source", args.source, args.newSource);

  const edits = args.edits ?? args.changes;
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (edit !== null && typeof edit === "object") {
        const e = edit as Record<string, unknown>;
        pushPair("edit", e.oldText ?? e.old ?? e.oldString, e.newText ?? e.new ?? e.newString ?? e.replacement);
      }
    }
  }
  if (parts.length === 1) {
    parts.push(shortJson(args, 400));
  }
  return parts.join("\n");
}

export interface ChatTurnStep {
  toolName: string;
  toolClass: ToolClass;
  allowed: boolean;
  summary: string;
  diagnostic?: Diagnostic;
  result?: unknown;
}

export interface ChatTurnInput {
  prompt: string;
  selection?: ExplorerRef[];
  provider: AgentProvider;
  gate: ApprovalGate;
  executor: ToolExecutor;
  availableTools?: string[];
  studioId?: string;
  /**
   * Skills catalog for routing (issue #5). When supplied, the router
   * selects the fewest relevant skills for the prompt and injects
   * their bodies via `ProviderTurnInput.skillsText`. When omitted,
   * no skills are injected (pre-#5 behaviour, unchanged).
   */
  availableSkills?: LoadedSkill[];
  /** Router cap. Default 2. */
  maxSkills?: number;
}

export interface ChatTurnResult {
  providerText: string;
  context: SelectionContext;
  steps: ChatTurnStep[];
  diagnostics: Diagnostic[];
  /** Router-selected skill names for this turn ([] when routing off/none matched). */
  selectedSkills: string[];
}
/**
 * Run one chat turn end-to-end. Provider failures become a
 * PROVIDER_TURN_FAILED diagnostic result (no steps executed) rather
 * than a throw, so the UI always has something structured to show.
 */
export async function runChatTurn(input: ChatTurnInput): Promise<ChatTurnResult> {
  const context = await assembleSelectionContext(input.selection ?? [], input.executor, {
    ...(input.studioId ? { studioId: input.studioId } : {}),
  });
  const diagnostics: Diagnostic[] = [...context.diagnostics];

  // Skills routing (issue #5): only when a catalog was supplied.
  const routed = input.availableSkills
    ? routeSkillsForPrompt(input.prompt, input.availableSkills, { ...(input.maxSkills !== undefined ? { maxSkills: input.maxSkills } : {}) })
    : { selectedNames: [] as string[], skillsText: "", diagnostics: [] as Diagnostic[] };
  diagnostics.push(...routed.diagnostics);
  const selectedSkills = routed.selectedNames;

  let proposed: ProposedToolCall[];
  let providerText = "";
  try {
    const turn = await input.provider.proposeTurn({
      prompt: input.prompt,
      contextText: context.text,
      selectionRefs: (input.selection ?? []).map((s) => s.ref),
      availableTools: input.availableTools ?? [],
      ...(routed.skillsText ? { skillsText: routed.skillsText, skillNames: selectedSkills } : {}),
    });
    providerText = turn.text;
    proposed = turn.toolCalls;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    diagnostics.push({
      code: "PROVIDER_TURN_FAILED",
      severity: "error",
      message: `Provider "${input.provider.id}" failed to propose a turn: ${detail}`,
      hint: "Check the provider probe (version/endpoint) and its env config; no tool calls were executed.",
    });
    return { providerText, context, steps: [], diagnostics, selectedSkills };
  }

  const steps: ChatTurnStep[] = [];
  for (const call of proposed) {
    const toolClass = classifyTool(call.toolName);
    const summary = call.summary ?? summarizeDiff(call.toolName, call.args);
    const decision = await input.gate.decide(call.toolName, call.args, summary);
    if (!decision.allowed) {
      const diagnostic = decision.diagnostic as Diagnostic;
      diagnostics.push(diagnostic);
      steps.push({ toolName: call.toolName, toolClass, allowed: false, summary, diagnostic });
      continue;
    }
    try {
      const result = await input.executor(call.toolName, call.args);
      steps.push({
        toolName: call.toolName,
        toolClass,
        allowed: true,
        summary,
        ...(decision.diagnostic ? { diagnostic: decision.diagnostic } : {}),
        result,
      });
      if (decision.diagnostic) diagnostics.push(decision.diagnostic);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const diagnostic: Diagnostic = {
        code: "TOOL_CALL_FAILED",
        severity: "error",
        message: `Tool "${call.toolName}" was approved but failed to execute: ${detail}`,
        hint: "Check the selected studio_id and that Studio is running with the place open, then retry.",
      };
      diagnostics.push(diagnostic);
      steps.push({ toolName: call.toolName, toolClass, allowed: true, summary, diagnostic });
    }
  }

  return { providerText, context, steps, diagnostics, selectedSkills };
}
