import type { ApprovalGate } from "../approvals";
import type { ToolExecutor } from "../chatTurn";
import type { Diagnostic } from "../diagnostics";

/**
 * Liveops / Open Cloud analytics Q&A (issue #9), behind the bundled
 * madblox-liveops skill (companion/skills/madblox-liveops).
 *
 * Classification (conservative, per docs/decisions/002-003 and the
 * official Open Cloud MCP warning that some scopes can spend):
 * EVERY operation below is write-class. Queries are funnelled
 * through Studio's credential-free `open_cloud_invoke` tool — the
 * same tool that can publish/upload/spend — and Studio-held scopes
 * are per user/game, so madblox cannot prove any given operation
 * is read-only or free. Therefore analytics reads that a direct
 * Open Cloud API key might classify as reads are still gated here:
 * in read_only mode a liveops query is denied with a diagnostic,
 * never silently sent. The operation allow-list below is the full
 * surface this client will emit; unknown operations are refused
 * before the gate or executor is touched.
 *
 * Tool argument shape is a GUESS (unobserved live): the official
 * docs publish `open_cloud_invoke` and its permission scopes, not
 * argument schemas. The shape mirrors the asset pipeline's
 * transport ({operation, ...} — see src/assets/openCloud.ts).
 * Confirm against a live helper and adjust here only.
 */

export const LIVEOPS_TOOL = "open_cloud_invoke";

export interface LiveOpsOperationEntry {
  operation: string;
  toolClass: "write";
  tool: typeof LIVEOPS_TOOL;
  note: string;
}

export const LIVEOPS_OPERATIONS: readonly LiveOpsOperationEntry[] = [
  { operation: "daily_active_users", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics: DAU for a universe over a date range (Open Cloud scope may spend)." },
  { operation: "monthly_active_users", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics: MAU for a universe over a date range." },
  { operation: "visits", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics: visit counts / place visits." },
  { operation: "retention", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics: cohort retention for a universe." },
  { operation: "revenue", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics: Robux revenue aggregates (spend-adjacent scope; gated)." },
  { operation: "game_passes", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics/catalogue: game-pass sales for a universe." },
  { operation: "developer_products", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics/catalogue: developer-product sales for a universe." },
  { operation: "player_sessions", toolClass: "write", tool: LIVEOPS_TOOL, note: "Analytics: concurrent/average player sessions." },
];

const BY_OPERATION = new Map(LIVEOPS_OPERATIONS.map((e) => [e.operation, e]));

/**
 * Class of an operation name: "write" for every allow-listed
 * operation, undefined for anything else (refuse, do not guess).
 */
export function classifyLiveOpsOperation(operation: string): "write" | undefined {
  return BY_OPERATION.get(operation)?.toolClass;
}

export interface LiveOpsQueryInput {
  operation: string;
  /** Operation parameters (dates, granularity, ...). Passed through. */
  params?: { [key: string]: unknown };
  universeId?: string | number;
  /** The user's natural-language question, recorded on the result. */
  question?: string;
}

export interface LiveOpsResult {
  ok: boolean;
  operation: string;
  toolClass: "write";
  question?: string;
  /** Short printable summary of the raw result. */
  summary: string;
  /** Raw open_cloud_invoke result, preserved verbatim. */
  raw?: unknown;
  diagnostics: Diagnostic[];
  /** Prompt-ready text block. */
  text: string;
}

function resultSummary(result: unknown): string {
  if (typeof result === "string") return result.slice(0, 1200);
  const rec = result !== null && typeof result === "object" ? (result as { [key: string]: unknown }) : null;
  if (rec && Array.isArray(rec.content)) {
    const texts = rec.content
      .map((item) => (item !== null && typeof item === "object" ? (item as { text?: unknown }).text : undefined))
      .filter((t): t is string => typeof t === "string");
    if (texts.length > 0) return texts.join("\n").slice(0, 1200);
  }
  try {
    return JSON.stringify(result) ?? String(result);
  } catch {
    return String(result);
  }
}

export interface LiveOpsClientDeps {
  executor: ToolExecutor;
  gate: ApprovalGate;
}

export class LiveOpsClient {
  private readonly deps: LiveOpsClientDeps;

  constructor(deps: LiveOpsClientDeps) {
    this.deps = deps;
  }

  /**
   * Answer one liveops question via a gated open_cloud_invoke
   * analytics operation. Write-class in every approval mode sense:
   * read_only denies (diagnostic, executor untouched), approve_edits
   * prompts, full_auto allows. Never throws.
   */
  async query(input: LiveOpsQueryInput): Promise<LiveOpsResult> {
    const entry = BY_OPERATION.get(input.operation);
    const baseText = input.question ? `Liveops question: ${input.question}\n` : "";
    if (!entry) {
      const diagnostic: Diagnostic = {
        code: "LIVEOPS_OPERATION_UNSUPPORTED",
        severity: "error",
        message: `Liveops operation "${input.operation}" is not in the allow-list.`,
        hint: `Supported operations: ${LIVEOPS_OPERATIONS.map((e) => e.operation).join(", ")}. Refusing to guess an Open Cloud operation name.`,
      };
      return {
        ok: false, operation: input.operation, toolClass: "write",
        ...(input.question ? { question: input.question } : {}),
        summary: diagnostic.message, diagnostics: [diagnostic],
        text: `${baseText}Liveops query refused: ${diagnostic.message}`,
      };
    }
    const args: { [key: string]: unknown } = {
      operation: entry.operation,
      ...(input.params ?? {}),
      ...(input.universeId !== undefined ? { universe_id: input.universeId } : {}),
    };
    try {
      const gated = await this.deps.gate.run(entry.tool, args, () => this.deps.executor(entry.tool, args), `Liveops ${entry.operation} via Open Cloud`);
      if (!gated.allowed) {
        const diagnostic = gated.decision.diagnostic as Diagnostic;
        return {
          ok: false, operation: entry.operation, toolClass: "write",
          ...(input.question ? { question: input.question } : {}),
          summary: `Liveops query denied by approval gate (${diagnostic.code}).`,
          diagnostics: [diagnostic],
          text: `${baseText}Liveops query ${entry.operation} denied: [${diagnostic.code}] ${diagnostic.message}`,
        };
      }
      const summary = resultSummary(gated.result);
      return {
        ok: true, operation: entry.operation, toolClass: "write",
        ...(input.question ? { question: input.question } : {}),
        summary, raw: gated.result,
        diagnostics: gated.decision.diagnostic ? [gated.decision.diagnostic] : [],
        text: `${baseText}Liveops ${entry.operation} (via ${entry.tool}, write-class):\n${summary}`,
      };
    } catch (error) {
      const diagnostic: Diagnostic = {
        code: "LIVEOPS_QUERY_FAILED",
        severity: "error",
        message: `Liveops ${entry.operation} failed: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Check the universe id, the Studio session's Open Cloud scopes (Studio holds them; madblox holds no key), then retry.",
      };
      return {
        ok: false, operation: entry.operation, toolClass: "write",
        ...(input.question ? { question: input.question } : {}),
        summary: diagnostic.message, diagnostics: [diagnostic],
        text: `${baseText}Liveops query failed: ${diagnostic.message}`,
      };
    }
  }
}
