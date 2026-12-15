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

/* Bidi/format controls stripped from display+outbound text: U+061C, U+200B-U+200F, U+202A-U+202E, U+2060-U+2069, U+FEFF. */
const BIDI_CONTROL_RANGES: [number, number][] = [[0x061c, 0x061c], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
const BIDI_CONTROL_RE = new RegExp("[" + BIDI_CONTROL_RANGES.map((range) => (range[0] === range[1] ? String.fromCharCode(range[0]) : String.fromCharCode(range[0]) + "-" + String.fromCharCode(range[1]))).join("") + "]", "g");

function sanitizeForDisplay(value: string): string {
  return value
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(BIDI_CONTROL_RE, "");
}

/* Mirror of approvals.ts approvalTargetKey: the string that keys the gate's generation counter. */
function targetKeyFor(toolName: string, args: Record<string, unknown>): string {
  const raw = args.path ?? args.target ?? args.script ?? args.name;
  return typeof raw === "string" ? raw : toolName;
}

function serializeContextValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function shortJson(value: unknown, limit = 1200): string {
  const clean = sanitizeForDisplay(serializeContextValue(value));
  return clean.length > limit ? `${clean.slice(0, limit)}… [truncated: showing ${limit} of ${clean.length} chars]` : clean;
}

/** Envelope text when an executor result is an MCP error envelope, else null. */
export function toolResultErrorText(result: unknown): string | null {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
  const rec = result as { [key: string]: unknown };
  if (rec.isError !== true) return null;
  const parts: string[] = [];
  if (Array.isArray(rec.content)) {
    for (const part of rec.content) {
      if (part !== null) {
        if (typeof part === "object") {
          const t = (part as { [key: string]: unknown }).text;
          if (typeof t === "string") parts.push(t);
        }
      }
    }
  }
  if (typeof rec.message === "string") parts.push(rec.message);
  if (typeof rec.error === "string") parts.push(rec.error);
  const text = parts.join(" ").trim();
  return text ? sanitizeForDisplay(text).slice(0, 500) : "tool reported isError with no detail text";
}

/**
 * Assemble selection context via read-class calls through `executor`.
 * Never calls a write-class tool; refused reads become diagnostics.
 */
export const MAX_SELECTION_CONTEXT_TOTAL_CHARS = 200000;
export const DEFAULT_SELECTION_CONTEXT_DEADLINE_MS = 30000;
export async function assembleSelectionContext(
  selection: ExplorerRef[],
  executor: ToolExecutor,
  options: { studioId?: string; maxTotalChars?: number; deadlineMs?: number } = {},
): Promise<SelectionContext> {
  const maxContextChars = 100000;
  const entries: SelectionContextEntry[] = [];
  const diagnostics: Diagnostic[] = [];
  const studioArgs = options.studioId ? { studio_id: options.studioId } : {};
  const maxTotalCharsValid = options.maxTotalChars === undefined || (Number.isInteger(options.maxTotalChars) && options.maxTotalChars > 0 && !(options.maxTotalChars > 2147483647));
  if (!maxTotalCharsValid) {
    diagnostics.push({
      code: "SELECTION_CONTEXT_MAX_TOTAL_INVALID",
      severity: "warn",
      message: `Selection maxTotalChars ${String(options.maxTotalChars)} is invalid (expected a positive integer number of characters up to 2147483647); falling back to ${MAX_SELECTION_CONTEXT_TOTAL_CHARS}.`,
      hint: `Omit maxTotalChars for the default ${MAX_SELECTION_CONTEXT_TOTAL_CHARS}, or pass a positive integer at most 2147483647.`,
    });
  }
  const maxTotalChars = maxTotalCharsValid && options.maxTotalChars !== undefined ? options.maxTotalChars : MAX_SELECTION_CONTEXT_TOTAL_CHARS;
  const deadlineValid = options.deadlineMs === undefined || (Number.isInteger(options.deadlineMs) && options.deadlineMs > 0 && !(options.deadlineMs > 2147483647));
  if (!deadlineValid) {
    diagnostics.push({
      code: "SELECTION_CONTEXT_DEADLINE_INVALID",
      severity: "warn",
      message: `Selection deadlineMs ${String(options.deadlineMs)} is invalid (expected a positive integer number of milliseconds up to 2147483647); falling back to ${DEFAULT_SELECTION_CONTEXT_DEADLINE_MS}ms.`,
      hint: `Omit deadlineMs for the default ${DEFAULT_SELECTION_CONTEXT_DEADLINE_MS}ms, or pass a positive integer at most 2147483647.`,
    });
  }
  const deadlineMs = deadlineValid && options.deadlineMs !== undefined ? options.deadlineMs : DEFAULT_SELECTION_CONTEXT_DEADLINE_MS;
  const startedAt = Date.now();
  let totalChars = 0;
  let deadlineHit = false;

  for (let refIndex = 0; refIndex < selection.length; refIndex += 1) {
    const ref = selection[refIndex]!;
    const reads: { [key: string]: unknown } = {};
    let failed = false;
    const calls: [string, { [key: string]: unknown }][] = [
      ["inspect_instance", { ...studioArgs, path: ref.ref }],
    ];
    if (looksLikeScript(ref)) {
      calls.push(["script_read", { ...studioArgs, path: ref.ref }]);
    }
    for (const [toolName, args] of calls) {
      try {
        const remainingMs = startedAt + deadlineMs - Date.now();
        if (remainingMs <= 0) { deadlineHit = true; break; }
        const execPromise = executor(toolName, args);
        execPromise.catch(() => undefined);
        let raceTimer: NodeJS.Timeout | undefined;
        const raced = await Promise.race([
          execPromise.then((v) => ({ kind: "ok" as const, value: v })),
          new Promise<{ kind: "deadline" }>((resolve) => { raceTimer = setTimeout(() => resolve({ kind: "deadline" }), remainingMs); }),
        ]);
        clearTimeout(raceTimer);
        if (raced.kind === "deadline") { deadlineHit = true; break; }
        const result = raced.value;
        const errorText = toolResultErrorText(result);
        if (errorText !== null) {
          failed = true;
          diagnostics.push({
            code: "SELECTION_CONTEXT_FAILED",
            severity: "warn",
            message: `Could not read Explorer selection "${ref.ref}" via ${toolName}: ${errorText}`,
            hint: "The turn continues without this node's context; check the selected studio_id and that Studio is reachable.",
          });
        } else {
          const serialized = sanitizeForDisplay(serializeContextValue(result));
          if (serialized.length > maxContextChars) {
            failed = true;
            diagnostics.push({
              code: "SELECTION_CONTEXT_TOO_LARGE",
              severity: "warn",
              message: `Explorer selection "${ref.ref}" context via ${toolName} is ${serialized.length} chars, over the ${maxContextChars}-char limit; it was excluded from this prompt (not silently truncated).`,
              hint: "Attach a smaller selection, or split the script, then send again.",
            });
          } else {
            reads[toolName] = result;
          }
        }
      } catch (error) {
        failed = true;
        const detail = error instanceof Error ? error.message : String(error);
        diagnostics.push({
          code: "SELECTION_CONTEXT_FAILED",
          severity: "warn",
          message: `Could not read Explorer selection "${ref.ref}" via ${toolName}: ${detail}`,
          hint: "The turn continues without this node's context; check the selected studio_id and that Studio is reachable.",
        });
      }
    }
    if (deadlineHit) {
      diagnostics.push({
        code: "SELECTION_CONTEXT_DEADLINE_EXCEEDED",
        severity: "warn",
        message: `Selection-context assembly exceeded its ${deadlineMs}ms overall deadline at "${ref.ref}"; ${selection.length - refIndex} remaining selection(s) were skipped and excluded from this prompt (not silently sent oversized or late).`,
        hint: "Attach a smaller selection, or split the reads, then send again.",
      });
      break;
    }
    if (failed) continue;
    let entryChars = sanitizeForDisplay(ref.ref).length;
    for (const value of Object.values(reads)) entryChars += sanitizeForDisplay(serializeContextValue(value)).length;
    if (totalChars + entryChars > maxTotalChars) {
      diagnostics.push({
        code: "SELECTION_CONTEXT_TOO_LARGE",
        severity: "warn",
        message: `Explorer selection "${ref.ref}" would take aggregate selection context to ${totalChars + entryChars} chars, over the ${maxTotalChars}-char aggregate cap; it and ${selection.length - refIndex - 1} remaining selection(s) were excluded from this prompt (not silently truncated).`,
        hint: "Attach a smaller selection, or split the script, then send again.",
      });
      break;
    }
    totalChars += entryChars;
    entries.push({ ref: ref.ref, ...(ref.className ? { className: ref.className } : {}), reads });
  }

  const lines: string[] = [];
  if (entries.length > 0) {
    lines.push("Explorer selection context:");
    for (const entry of entries) {
      lines.push(`- ${entry.ref}${entry.className ? ` (${entry.className})` : ""}`);
      for (const [toolName, result] of Object.entries(entry.reads)) {
        lines.push(`  ${toolName}: ${sanitizeForDisplay(serializeContextValue(result))}`);
      }
    }
  }
  return { entries, diagnostics, text: sanitizeForDisplay(lines.join("\n")) };
}

/** Best-effort reviewable diff/summary for a proposed call. */
export const MAX_SUMMARY_CHARS = 8000;
export const MAX_SUMMARY_LINES = 200;
export function summarizeDiff(toolName: string, args: { [key: string]: unknown }): string {
  const parts: string[] = [];
  let omitted = 0;
  const neutralizeForgedLines = (text: string): string =>
    text.split("\n").map((line) => (/^\s*[+\-@]/.test(line) ? "  " + line : line)).join("\n");
  const target = args.path ?? args.target ?? args.script ?? args.name;
  const headerText = neutralizeForgedLines(sanitizeForDisplay(typeof target === "string" ? `${toolName} ${target}` : toolName));
  parts.push(headerText.length > 500 ? `${headerText.slice(0, 500)}… [truncated header: showing 500 of ${headerText.length} chars]` : headerText);
  let currentLen = parts[0]!.length;
  let attemptedLines = 0;
  let shownLines = 0;
  let skippedLines = 0;
  const pushPair = (label: string, before: unknown, after: unknown) => {
    const show = (prefix: string, value: unknown) => {
      if (typeof value === "string") {
        if (value.length > 0) {
          const clean = neutralizeForgedLines(sanitizeForDisplay(value));
          const shown = clean.length > 400 ? `${clean.slice(0, 400)}… [truncated: showing 400 of ${clean.length} chars]` : clean;
          const line = `${prefix} ${label}: ${shown}`;
          attemptedLines += 1;
          if (currentLen + line.length + 1 > MAX_SUMMARY_CHARS || parts.length > MAX_SUMMARY_LINES) { skippedLines += 1; return; }
          parts.push(line);
          currentLen += line.length + 1;
          shownLines += 1;
        }
      }
    };
    show("-", before);
    show("+", after);
    return typeof before === "string" || typeof after === "string";
  };
  const countPair = (before: unknown, after: unknown) => {
    if (before === undefined) {
      if (after === undefined) return;
    }
    if (typeof before !== "string") {
      if (typeof after !== "string") omitted += 1;
    }
  };
  countPair(args.oldText ?? args.old, args.newText ?? args.new);
  pushPair("old", args.oldText ?? args.old, args.newText ?? args.new);
  countPair(args.source, args.newSource);
  pushPair("source", args.source, args.newSource);
  const edits = args.edits ?? args.changes;
  if (edits !== undefined) {
    if (!Array.isArray(edits)) {
      omitted += 1;
    } else {
      for (const edit of edits) {
        if (edit === null || typeof edit !== "object" || Array.isArray(edit)) {
          omitted += 1;
        } else {
          const e = edit as { [key: string]: unknown };
          const before = e.oldText ?? e.old ?? e.oldString;
          const after = e.newText ?? e.new ?? e.newString ?? e.replacement;
          if (typeof before === "string" || typeof after === "string") pushPair("edit", before, after);
          else omitted += 1;
        }
      }
    }
  }
  if (parts.length === 1) {
    parts.push(shortJson(args, 400));
  }
  if (omitted > 0) parts.push(`+ ${omitted} unrecognised edit entries omitted from this summary (the full arguments still execute as proposed, so review them directly)`);
  if (skippedLines > 0) parts.push(`+ ${skippedLines} summary line(s) omitted: summary truncated at the ${MAX_SUMMARY_CHARS}-char/${MAX_SUMMARY_LINES}-line cap (showing ${shownLines} of ${attemptedLines} lines)`);
  let out = sanitizeForDisplay(parts.join("\n"));
  const noteLinesOf = (value: string): string[] => value.split("\n").filter((line) => /unrecognised edit entries omitted|summary truncated at the/.test(line));
  if (out.split("\n").length > MAX_SUMMARY_LINES) {
    const notes = noteLinesOf(out);
    const bodyLines = out.split("\n").filter((line) => notes.indexOf(line) === -1);
    out = [...bodyLines.slice(0, Math.max(0, MAX_SUMMARY_LINES - notes.length)), ...notes].join("\n");
  }
  if (out.length > MAX_SUMMARY_CHARS) {
    const notes = noteLinesOf(out);
    const noteText = notes.join("\n");
    const bodyText = out.split("\n").filter((line) => notes.indexOf(line) === -1).join("\n");
    const room = Math.max(0, MAX_SUMMARY_CHARS - noteText.length - (noteText ? 1 : 0));
    out = noteText ? `${bodyText.slice(0, room)}\n${noteText}` : bodyText.slice(0, room);
    if (out.length > MAX_SUMMARY_CHARS) out = out.slice(0, MAX_SUMMARY_CHARS);
  }
  return out;
}

export interface ChatTurnStep {
  toolName: string;
  toolClass: ToolClass;
  allowed: boolean;
  /** True only when the executor returned a non-error result. */
  applied?: boolean;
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
  selectionContextMaxTotalChars?: number;
  selectionContextDeadlineMs?: number;
}

export interface ChatTurnResult {
  providerText: string;
  context: SelectionContext;
  steps: ChatTurnStep[];
  diagnostics: Diagnostic[];
  /** Router-selected skill names for this turn ([] when routing off/none matched). */
  selectedSkills: string[];
  /** Provider that actually answered this turn (attribution; last-answering label source). */
  providerId?: string;
  /** True when proposeTurn resolved (provider answered), even if calls were refused. */
  providerAnswered?: boolean;
}
/**
 * Run one chat turn end-to-end. Provider failures become a
 * PROVIDER_TURN_FAILED diagnostic result (no steps executed) rather
 * than a throw, so the UI always has something structured to show.
 */
let chatTurnInFlight = false;
async function runChatTurnInner(input: ChatTurnInput): Promise<ChatTurnResult> {
  const context = await assembleSelectionContext(input.selection ?? [], input.executor, {
    ...(input.studioId ? { studioId: input.studioId } : {}),
    ...(input.selectionContextMaxTotalChars !== undefined ? { maxTotalChars: input.selectionContextMaxTotalChars } : {}),
    ...(input.selectionContextDeadlineMs !== undefined ? { deadlineMs: input.selectionContextDeadlineMs } : {}),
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
  let turnDiagnostics: Diagnostic[] = [];
  let providerAnswered = false;
  try {
    const turn = await input.provider.proposeTurn({
      prompt: input.prompt,
      contextText: context.text,
      selectionRefs: context.entries.map((entry) => entry.ref),
      availableTools: input.availableTools ?? [],
      ...(routed.skillsText ? { skillsText: routed.skillsText, skillNames: selectedSkills } : {}),
    });
    providerText = turn.text;
    proposed = turn.toolCalls;
    turnDiagnostics = turn.diagnostics ?? [];
  } catch (error) {
    const detail = sanitizeForDisplay(error instanceof Error ? error.message : String(error));
    let errCode: string | undefined;
    let errHint: string | undefined;
    if (error !== null && typeof error === "object") {
      if ("code" in error && typeof error.code === "string") errCode = error.code;
      if (!errCode && "endpointCode" in error && typeof error.endpointCode === "string") errCode = error.endpointCode;
      if ("endpointHint" in error && typeof error.endpointHint === "string") errHint = error.endpointHint;
    }
    if (errCode === "PROVIDER_SIGNED_OUT") {
      const signedOutHint = errHint ?? "Sign in to the CLI yourself (run the CLI and sign in / login inside it), then probe again. madblox holds no subscription credentials.";
      diagnostics.push({
        code: "PROVIDER_SIGNED_OUT",
        severity: "error",
        message: `Provider "${input.provider.id}" failed signed-out: ${detail}`,
        hint: signedOutHint,
      });
      diagnostics.push({
        code: "PROVIDER_TURN_FAILED",
        severity: "error",
        message: `Provider "${input.provider.id}" failed to propose a turn: ${detail}`,
        hint: signedOutHint,
      });
    } else {
      diagnostics.push({
        code: "PROVIDER_TURN_FAILED",
        severity: "error",
        message: `Provider "${input.provider.id}" failed to propose a turn: ${detail}`,
        hint: "Check the provider probe (version/endpoint) and its env config; no tool calls were executed.",
      });
    }
    return { providerText, context, steps: [], diagnostics, selectedSkills, providerId: input.provider.id, providerAnswered: false };
  }
  providerAnswered = true;
  diagnostics.push(...turnDiagnostics);
  if (turnDiagnostics.some((d) => d.code === "PROVIDER_TOOL_ARGS_INVALID" || (d.code === "PROVIDER_OUTPUT_TRUNCATED" && /finish_reason "length"/.test(d.message)))) {
    return { providerText, context, steps: [], diagnostics, selectedSkills, providerId: input.provider.id, providerAnswered };
  }

  const steps: ChatTurnStep[] = [];
  const generationAtProposal = proposed.map((call) => input.gate.generationFor(call.toolName, call.args));
  const argsAtProposal = proposed.map((call) => {
    try {
      return JSON.stringify(input.studioId ? { ...call.args, studio_id: input.studioId } : call.args) ?? "";
    } catch {
      return String(input.studioId ? { ...call.args, studio_id: input.studioId } : call.args);
    }
  });
  let callIndex = -1;
  for (const call of proposed) {
    callIndex += 1;
    const toolClass = classifyTool(call.toolName);
    const effectiveArgs: Record<string, unknown> = input.studioId ? { ...call.args, studio_id: input.studioId } : call.args;
    const summary = (call.summary ?? summarizeDiff(call.toolName, effectiveArgs)) + (input.studioId ? ` [studio_id: ${input.studioId}]` : "");
    const decision = await input.gate.decide(call.toolName, effectiveArgs, summary);
    if (!decision.allowed) {
      const diagnostic = decision.diagnostic as Diagnostic;
      diagnostics.push(diagnostic);
      steps.push({ toolName: call.toolName, toolClass, allowed: false, applied: false, summary, diagnostic });
      continue;
    }
    if (toolClass === "write") {
      const nowMode = input.gate.mode;
      let modeDiagnostic: Diagnostic | null = null;
      if (nowMode === "read_only") {
        modeDiagnostic = { code: "TOOL_WRITE_DENIED_READ_ONLY", severity: "error", message: `Write-class tool "${call.toolName}" refused at apply time: approval mode is now read_only (re-read at apply time, not only at decision time); nothing was applied.`, hint: "Switch the approval mode to approve_edits or full_auto and re-propose the call, or ask for a read-only inspection." };
      } else if (decision.mode === "full_auto" && nowMode === "approve_edits") {
        modeDiagnostic = { code: "TOOL_APPROVAL_MODE_CHANGED", severity: "error", message: `Write-class tool "${call.toolName}" refused at apply time: approval mode changed from full_auto to approve_edits after the decision and no prompt was shown; nothing was applied.`, hint: "Re-propose the tool call so it is prompted under the current approve_edits mode." };
      }
      if (modeDiagnostic) {
        diagnostics.push(modeDiagnostic);
        steps.push({ toolName: call.toolName, toolClass, allowed: false, applied: false, summary, diagnostic: modeDiagnostic });
        continue;
      }
    }
    if (toolClass === "write") {
      let nowArgs = "";
      try {
        nowArgs = JSON.stringify(effectiveArgs) ?? "";
      } catch {
        nowArgs = String(effectiveArgs);
      }
      if (input.gate.generationFor(call.toolName, call.args) !== generationAtProposal[callIndex] || nowArgs !== argsAtProposal[callIndex]) {
        const targetRaw = call.args.path ?? call.args.target ?? call.args.script ?? call.args.name;
        const targetLabel = typeof targetRaw === "string" ? targetRaw : call.toolName;
        const diagnostic: Diagnostic = {
          code: "TOOL_STALE_GENERATION",
          severity: "error",
          message: `Stale approval refused: target "${targetLabel}" changed since the proposal (generation ${generationAtProposal[callIndex]} superseded); nothing was applied.`,
          hint: "Re-propose the change against the current text, then approve the fresh proposal.",
        };
        diagnostics.push(diagnostic);
        steps.push({ toolName: call.toolName, toolClass, allowed: false, applied: false, summary, diagnostic });
        continue;
      }
    }
    const generationBeforeExecute = toolClass === "write" ? input.gate.generationFor(call.toolName, call.args) : null;
    try {
      const result = await input.executor(call.toolName, effectiveArgs);
      const errorText = toolResultErrorText(result);
      if (errorText !== null) {
        const diagnostic: Diagnostic = {
          code: "TOOL_CALL_FAILED",
          severity: "error",
          message: `Tool "${call.toolName}" was approved but failed to execute: ${errorText}`,
          hint: "The tool reported an error (isError) and nothing was applied; check the selected studio_id and that Studio is running with the place open, then retry.",
        };
        if (decision.diagnostic) diagnostics.push(decision.diagnostic);
        diagnostics.push(diagnostic);
        steps.push({ toolName: call.toolName, toolClass, allowed: true, applied: false, summary, diagnostic, result });
        continue;
      }
      steps.push({
        toolName: call.toolName,
        toolClass,
        allowed: true,
        applied: true,
        summary,
        ...(decision.diagnostic ? { diagnostic: decision.diagnostic } : {}),
        result,
      });
      if (decision.diagnostic) diagnostics.push(decision.diagnostic);
      if (toolClass === "write") {
        let externallyChanged = false;
        if (generationBeforeExecute !== null) externallyChanged = input.gate.generationFor(call.toolName, call.args) !== generationBeforeExecute;
        const nextGeneration = input.gate.bumpGeneration(call.toolName, call.args);
        if (!externallyChanged) {
          const ownTarget = targetKeyFor(call.toolName, call.args);
          for (let j = callIndex + 1; proposed.length > j; j += 1) {
            if (targetKeyFor(proposed[j]!.toolName, proposed[j]!.args) === ownTarget) {
              generationAtProposal[j] = nextGeneration;
            }
          }
        }
      }
    } catch (error) {
      const detail = sanitizeForDisplay(error instanceof Error ? error.message : String(error));
      const diagnostic: Diagnostic = {
        code: "TOOL_CALL_FAILED",
        severity: "error",
        message: `Tool "${call.toolName}" was approved but failed to execute: ${detail}`,
        hint: "Check the selected studio_id and that Studio is running with the place open, then retry.",
      };
      diagnostics.push(diagnostic);
      steps.push({ toolName: call.toolName, toolClass, allowed: true, applied: false, summary, diagnostic });
    }
  }

  return { providerText, context, steps, diagnostics, selectedSkills, providerId: input.provider.id, providerAnswered };
}

/**
 * Single-flight send guard below the renderer: a concurrent send while a
 * turn is in flight is refused with a coded diagnostic instead of reaching
 * the provider a second time. The lock releases when the turn settles.
 */
export async function runChatTurn(input: ChatTurnInput): Promise<ChatTurnResult> {
  if (chatTurnInFlight) {
    return {
      providerText: "",
      context: { entries: [], diagnostics: [], text: "" },
      steps: [],
      diagnostics: [{ code: "CHAT_TURN_IN_PROGRESS", severity: "error" as const, message: "Chat turn already in progress; concurrent send refused (single-flight).", hint: "Wait for the in-flight turn to finish, then send again." }],
      selectedSkills: [],
      providerId: input.provider.id,
      providerAnswered: false,
    };
  }
  chatTurnInFlight = true;
  try {
    return await runChatTurnInner(input);
  } finally {
    chatTurnInFlight = false;
  }
}
