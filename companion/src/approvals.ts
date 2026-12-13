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
  return value !== undefined && (APPROVAL_MODES as readonly string[]).includes(value)
    ? (value as ApprovalMode)
    : fallback;
}

export interface ApprovalRequest {
  toolName: string;
  toolClass: ToolClass;
  args: Record<string, unknown>;
  summary?: string;
  timeoutMs: number;
}

export type ApprovalCallback = (request: ApprovalRequest) => Promise<boolean>;

export interface ApprovalDecision {
  allowed: boolean;
  mode: ApprovalMode;
  toolName: string;
  toolClass: ToolClass;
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

export class ApprovalGate {
  private modeValue: ApprovalMode;
  private readonly approveCallback: ApprovalCallback | undefined;
  private readonly timeoutMs: number;
  /** Loud fallback notice when a configured timeoutMs was invalid (DS-7). */
  readonly timeoutDiagnostic: Diagnostic | null;
  /** FIFO tail serializing approve_edits prompts: one callback outstanding at a time. */
  private approvalTail: Promise<void> = Promise.resolve();

  constructor(options: ApprovalGateOptions = {}) {
    this.modeValue = options.mode ?? "read_only";
    this.approveCallback = options.approve;
    if (
      options.timeoutMs !== undefined &&
      !(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 && options.timeoutMs <= 2147483647)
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
    // never have two approval callbacks outstanding at once.
    const run = this.approvalTail.then(() =>
      this.promptDecision(toolName, toolClass, args, summary, mode, unknownNote),
    );
    this.approvalTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async promptDecision(
    toolName: string,
    toolClass: ToolClass,
    args: Record<string, unknown>,
    summary: string | undefined,
    mode: ApprovalMode,
    unknownNote: string,
  ): Promise<ApprovalDecision> {
    if (!this.approveCallback) {
      return denied(
        mode, toolName, toolClass, "TOOL_APPROVAL_UNAVAILABLE",
        `Write-class tool "${toolName}" denied: approval mode is approve_edits but no approval callback is configured.${unknownNote}`,
        "Configure an approval callback (companion UI) or switch modes explicitly; madblox never approves unattended in approve_edits.",
      );
    }

    const request: ApprovalRequest = { toolName, toolClass, args, ...(summary !== undefined ? { summary } : {}), timeoutMs: this.timeoutMs };
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        this.approveCallback(request).then(
          (value) => ({ kind: "answer" as const, value }),
          (error: unknown) => ({ kind: "error" as const, value: error }),
        ),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), this.timeoutMs);
        }),
      ]);
      if (outcome.kind === "timeout") {
        return denied(
          mode, toolName, toolClass, "TOOL_APPROVAL_TIMEOUT",
          `Write-class tool "${toolName}" denied: no approval within ${this.timeoutMs}ms (timeout = deny).${unknownNote}`,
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
      return {
        allowed: true, mode, toolName, toolClass,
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
      if (timer) clearTimeout(timer);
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
    return { allowed: true, decision, result: await execute() };
  }
}
