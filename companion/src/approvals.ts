import type { Diagnostic } from "./diagnostics";
import { classifyTool, isKnownTool, type ToolClass } from "./toolClassification";

/**
 * Approval engine (headless, GUI-free, unit-tested).
 *
 * Modes:
 *  - "read_only"     — every write-class call is denied. Reads allowed.
 *  - "approve_edits" — every write-class call needs an async approval
 *                      callback to return true within the timeout.
 *                      Deny / timeout / no callback / callback error
 *                      all = deny. Never a silent drop: each denial
 *                      carries a structured {@link Diagnostic}.
 *  - "full_auto"     — write-class calls allowed without prompting.
 *
 * Read-class calls are always allowed in every mode and never invoke
 * the approval callback.
 */

export type ApprovalMode = "read_only" | "approve_edits" | "full_auto";

export const APPROVAL_MODES: readonly ApprovalMode[] = ["read_only", "approve_edits", "full_auto"];

export function parseApprovalMode(value: string | undefined, fallback: ApprovalMode = "read_only"): ApprovalMode {
  return parseApprovalModeDetailed(value, fallback).mode;
}

export interface ParsedApprovalMode {
  mode: ApprovalMode;
  diagnostic: Diagnostic | null;
  valid: boolean;
}

/** Invalid values are diagnosed, never silently accepted; callers must keep the gate unchanged on diagnostic. */
export function parseApprovalModeDetailed(value: unknown, fallback: ApprovalMode = "read_only"): ParsedApprovalMode {
  if (value === undefined) return { mode: fallback, diagnostic: null, valid: true };
  if (typeof value === "string") {
    const candidate = /[\r\n]/.test(value) ? value.trim() : value;
    if ((APPROVAL_MODES as readonly string[]).includes(candidate)) return { mode: candidate as ApprovalMode, diagnostic: null, valid: true };
  }
  const shown = typeof value === "string" ? (value === "" ? "(empty string)" : `"${value}"`) : `${typeof value} ${String(value)}`;
  const diagnostic: Diagnostic = {
    code: "APPROVAL_MODE_INVALID",
    severity: "error",
    message: `Invalid approval mode ${shown} rejected; expected one of ${APPROVAL_MODES.join(", ")}. The approval mode was not changed (no silent fallback was applied as a confirmed change).`,
    hint: `Set a valid approval mode (${APPROVAL_MODES.join(", ")}), for example MADBLOX_APPROVAL_MODE=read_only, then restart/refresh.`,
  };
  return { mode: fallback, diagnostic, valid: false };
}

export interface ApprovalRequest {
  toolName: string;
  toolClass: ToolClass;
  args: Record<string, unknown>;
  summary?: string;
  timeoutMs: number;
  generation?: number;
}

export type ApprovalCallback = (request: ApprovalRequest) => Promise<boolean>;

export interface ApprovalDecision {
  allowed: boolean;
  mode: ApprovalMode;
  toolName: string;
  toolClass: ToolClass;
  generation?: number;
  /** Present iff denied (or an unknown tool was allowed in full_auto, as a warn). */
  diagnostic?: Diagnostic;
}

export interface ApprovalGateOptions {
  mode?: ApprovalMode;
  approve?: ApprovalCallback;
  /** approve_edits timeout per write (default 30000). */
  timeoutMs?: number;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 30000;
const DEFAULT_TIMEOUT_MS = DEFAULT_APPROVAL_TIMEOUT_MS;

function denied(mode: ApprovalMode, toolName: string, toolClass: ToolClass, code: string, message: string, hint: string): ApprovalDecision {
  return {
    allowed: false,
    mode,
    toolName,
    toolClass,
    diagnostic: { code, severity: "error", message, hint },
  };
}

function approvalTargetKey(toolName: string, args: { [key: string]: unknown }): string {
  const raw = args.path ?? args.target ?? args.script ?? args.name;
  return typeof raw === "string" ? raw : toolName;
}

function snapshotArgs(args: { [key: string]: unknown }): string {
  try {
    return JSON.stringify(args) ?? String(args);
  } catch {
    return String(args);
  }
}

export class ApprovalGate {
  private modeValue: ApprovalMode;
  private readonly approveCallback: ApprovalCallback | undefined;
  private readonly timeoutMs: number;
  /** Loud fallback notice when a configured timeoutMs was invalid (DS-7). */
  readonly timeoutDiagnostic: Diagnostic | null;
  /** FIFO tail serializing approve_edits prompts: one callback outstanding at a time. */
  private approvalTail: Promise<void> = Promise.resolve();
  private readonly generations: { [key: string]: number } = {};

  constructor(options: ApprovalGateOptions = {}) {
    this.modeValue = options.mode ?? "read_only";
    this.approveCallback = options.approve;
    if (
      options.timeoutMs !== undefined &&
      !(Number.isInteger(options.timeoutMs) && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 && options.timeoutMs > 2147483647 ? false : Number.isInteger(options.timeoutMs) && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)
    ) {
      this.timeoutMs = DEFAULT_TIMEOUT_MS;
      this.timeoutDiagnostic = {
        code: "APPROVAL_TIMEOUT_INVALID",
        severity: "warn",
        message: `Approval timeoutMs ${String(options.timeoutMs)} is not a valid timeout (expected a positive finite number of milliseconds); falling back to ${DEFAULT_TIMEOUT_MS}ms.`,
        hint: `Omit timeoutMs for the default ${DEFAULT_TIMEOUT_MS}ms, or pass a positive finite number of milliseconds.`,
      };
    } else {
      this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      this.timeoutDiagnostic = null;
    }
  }

  get mode(): ApprovalMode {
    return this.modeValue;
  }

  setMode(mode: ApprovalMode): void {
    this.modeValue = mode;
  }

  /** Current generation for a write target (proposal currency token). */
  generationFor(toolName: string, args: { [key: string]: unknown } = {}): number {
    return this.generations[approvalTargetKey(toolName, args)] ?? 0;
  }

  /** Mark a target superseded (called after a write to it is applied). */
  bumpGeneration(toolName: string, args: { [key: string]: unknown } = {}): number {
    const key = approvalTargetKey(toolName, args);
    const next = (this.generations[key] ?? 0) + 1;
    this.generations[key] = next;
    return next;
  }

  /** Classify + decide for one proposed call. Never throws. */
  async decide(toolName: string, args: Record<string, unknown> = {}, summary?: string): Promise<ApprovalDecision> {
    const toolClass = classifyTool(toolName);
    const mode = this.modeValue;

    if (toolClass === "read") {
      return { allowed: true, mode, toolName, toolClass };
    }

    const unknownNote = isKnownTool(toolName)
      ? ""
      : ` Tool "${toolName}" is not in the documented Studio MCP taxonomy and defaults to write-class.`;

    if (mode === "read_only") {
      return denied(
        mode, toolName, toolClass, "TOOL_WRITE_DENIED_READ_ONLY",
        `Write-class tool "${toolName}" denied: approval mode is read_only.${unknownNote}`,
        "Switch the approval mode to approve_edits or full_auto to permit writes, or ask the agent for a read-only inspection instead.",
      );
    }

    if (mode === "full_auto") {
      return {
        allowed: true, mode, toolName, toolClass,
        ...(isKnownTool(toolName)
          ? {}
          : {
              diagnostic: {
                code: "TOOL_UNKNOWN_TOOL_WRITE_CLASS",
                severity: "warn" as const,
                message: `Unknown tool "${toolName}" allowed in full_auto mode; unknown tools default to write-class.`,
                hint: "Review the taxonomy in companion/README.md; if Studio added this tool, add its classification explicitly.",
              },
            }),
      };
    }

    // approve_edits: serialize prompts FIFO so concurrent write calls
    // never have two approval callbacks outstanding at once. DS-4: the
    // deadline is measured from ENQUEUE (now), not from when the queued
    // prompt finally runs, so queued prompts expire on schedule.
    const enqueuedAt = Date.now();
    const deadline = enqueuedAt + this.timeoutMs;
    const run = this.approvalTail.then(() =>
      this.promptDecision(toolName, toolClass, args, summary, mode, unknownNote, deadline),
    );
    this.approvalTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private applyTimeDenied(toolName: string, toolClass: ToolClass, decisionMode: ApprovalMode): ApprovalDecision | null {
    const now = this.modeValue;
    if (toolClass === "read" || now !== "read_only") {
      if (decisionMode === "full_auto" && now === "approve_edits" && toolClass === "write") {
        return denied(now, toolName, toolClass, "TOOL_APPROVAL_MODE_CHANGED", `Write-class tool "${toolName}" refused at apply time: approval mode changed from full_auto to approve_edits after the decision and no prompt was shown; nothing was applied.`, "Re-propose the tool call so it is prompted under the current approve_edits mode.");
      }
      return null;
    }
    return denied(now, toolName, toolClass, "TOOL_WRITE_DENIED_READ_ONLY", `Write-class tool "${toolName}" refused at apply time: approval mode is now read_only (re-read at apply time, not only at decision time); nothing was applied.`, "Switch the approval mode to approve_edits or full_auto and re-propose the call, or ask for a read-only inspection.");
  }

  private async promptDecision(
    toolName: string,
    toolClass: ToolClass,
    args: Record<string, unknown>,
    summary: string | undefined,
    mode: ApprovalMode,
    unknownNote: string,
    deadline: number,
  ): Promise<ApprovalDecision> {
    const remainingAtStart = deadline - Date.now();
    if (remainingAtStart <= 0) {
      return denied(
        mode, toolName, toolClass, "TOOL_APPROVAL_TIMEOUT",
        `Write-class tool "${toolName}" denied: approval expired while queued (deadline measured from enqueue; ${this.timeoutMs}ms elapsed before the prompt ran; timeout = deny).${unknownNote}`,
        "Re-propose the tool call for a fresh prompt; timeouts always deny.",
      );
    }
    if (!this.approveCallback) {
      return denied(
        mode, toolName, toolClass, "TOOL_APPROVAL_UNAVAILABLE",
        `Write-class tool "${toolName}" denied: approval mode is approve_edits but no approval callback is configured.${unknownNote}`,
        "Configure an approval callback (companion UI) or switch modes explicitly; madblox never approves unattended in approve_edits.",
      );
    }
    const generation = this.generationFor(toolName, args);
    const argsSnapshot = snapshotArgs(args);
    const request: ApprovalRequest = { toolName, toolClass, args, ...(summary !== undefined ? { summary } : {}), timeoutMs: remainingAtStart, generation };
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        this.approveCallback(request).then(
          (value) => ({ kind: "answer" as const, value }),
          (error: unknown) => ({ kind: "error" as const, value: error }),
        ),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), remainingAtStart);
        }),
      ]);
      if (outcome.kind === "timeout") {
        return denied(
          mode, toolName, toolClass, "TOOL_APPROVAL_TIMEOUT",
          `Write-class tool "${toolName}" denied: no approval within ${this.timeoutMs}ms of enqueue (deadline measured from enqueue; timeout = deny).${unknownNote}`,
          "Approve()/deny promptly in the companion UI, or raise the approval timeout; timeouts always deny.",
        );
      }
      if (outcome.kind === "error") {
        const detail = outcome.value instanceof Error ? outcome.value.message : String(outcome.value);
        return denied(
          mode, toolName, toolClass, "TOOL_APPROVAL_ERROR",
          `Write-class tool "${toolName}" denied: approval callback failed (${detail}).${unknownNote}`,
          "Check the approval UI path; a failed approval callback always denies.",
        );
      }
      if (outcome.value !== true) {
        return denied(
          mode, toolName, toolClass, "TOOL_APPROVAL_DENIED",
          `Write-class tool "${toolName}" denied by the approver in approve_edits mode.${unknownNote}`,
          "The user denied this change. Ask for a revised proposal or a read-only inspection.",
        );
      }
      if (this.generationFor(toolName, args) !== generation || snapshotArgs(args) !== argsSnapshot) {
        const target = approvalTargetKey(toolName, args);
        return denied(
          mode, toolName, toolClass, "TOOL_STALE_GENERATION",
          `Write-class tool "${toolName}" refused as stale: target "${target}" changed since the proposal (generation ${generation} superseded); nothing was applied.${unknownNote}`,
          "Re-propose the change against the current text, then approve the fresh proposal.",
        );
      }
      return {
        allowed: true, mode, toolName, toolClass, generation,
        ...(isKnownTool(toolName)
          ? {}
          : {
              diagnostic: {
                code: "TOOL_UNKNOWN_TOOL_WRITE_CLASS",
                severity: "warn" as const,
                message: `Unknown tool "${toolName}" approved; unknown tools default to write-class.`,
                hint: "Review the taxonomy in companion/README.md; if Studio added this tool, add its classification explicitly.",
              },
            }),
      };
    } finally {
      clearTimeout(timer);
    }
  }


  /**
   * Decide, and only if allowed run `execute`. Denials never call
   * `execute` and always return their structured diagnostic.
   */
  async run<T>(
    toolName: string,
    args: Record<string, unknown>,
    execute: () => Promise<T>,
    summary?: string,
  ): Promise<{ allowed: boolean; decision: ApprovalDecision; result?: T }> {
    const decision = await this.decide(toolName, args, summary);
    if (!decision.allowed) {
      return { allowed: false, decision };
    }
    const applyDenied = this.applyTimeDenied(toolName, decision.toolClass, decision.mode);
    if (applyDenied) return { allowed: false, decision: applyDenied };
    return { allowed: true, decision, result: await execute() };
  }
}
