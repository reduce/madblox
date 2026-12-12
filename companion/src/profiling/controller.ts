import type { ApprovalGate } from "../approvals";
import type { ToolExecutor } from "../chatTurn";
import type { Diagnostic } from "../diagnostics";
import { consoleLinesFrom, PLAYTEST_CONSOLE_TOOL, type PlaytestController } from "../playtest/session";
import { parseHotspots, profileReportToContextText, type ProfilingReport } from "./report";

/**
 * Profiling pass (issue #9) over the broker executor.
 *
 * Strategy, in order:
 *  1. Helper-advertised profiling tools. The official Studio MCP tool
 *     list (Creator Hub, fetched 2026-12-11) publishes no dedicated
 *     profiling/microprofile tool name, so candidate names below are
 *     GUESS names (unobserved schemas). A candidate is only ever
 *     called when the connected helper's tools/list advertises it,
 *     and it is NOT read-class in the taxonomy — unknown means
 *     write-class by default, so the shared approval gate decides
 *     before any call. A denial is recorded; the pass falls through.
 *  2. Read-class fallback: get_studio_state + get_console_output
 *     (both read-class). Profile/frame-flavoured console lines are
 *     surfaced. This is microprofile-style evidence produced in
 *     Studio (e.g. a paused MicroProfiler capture), not a structured
 *     capture — the report says so via supported:false,
 *     source:"read-class-fallback" and PROFILING_UNSUPPORTED.
 *
 * Never throws: every failure is a diagnostic on the report.
 */

export const PROFILING_STUDIO_STATE_TOOL = "get_studio_state";

/**
 * Candidate profiling tool names to try IF the helper advertises
 * them. GUESS (unobserved): official docs publish no such tool;
 * these names only ever run when tools/list contains them.
 */
export const PROFILING_TOOL_CANDIDATES: readonly string[] = [
  "get_microprofile_capture",
  "get_profile_capture",
  "microprofile_capture",
  "get_script_profile",
];

const PROFILE_LINE_PATTERN = /profil|microprofile|frame|fps|hotspot/i;

export type ToolNameLister = () => Promise<readonly string[]>;
export interface ProfilingControllerDeps {
  executor: ToolExecutor;
  gate: ApprovalGate;
  /** Advertised tool names from the helper (tools/list). */
  listToolNames?: ToolNameLister;
  /** When set, reports attach to the named playtest session record. */
  playtest?: PlaytestController;
  /** Candidate profiling tool names (default PROFILING_TOOL_CANDIDATES). */
  candidates?: readonly string[];
  now?: () => Date;
}

export interface ProfilingPassResult {
  ok: boolean;
  report: ProfilingReport;
  diagnostic?: Diagnostic;
}

export class ProfilingController {
  private readonly deps: ProfilingControllerDeps;
  private readonly reports: ProfilingReport[] = [];
  private seq = 0;

  constructor(deps: ProfilingControllerDeps) {
    this.deps = deps;
  }

  listReports(sessionId?: string): ProfilingReport[] {
    return sessionId ? this.reports.filter((r) => r.sessionId === sessionId) : [...this.reports];
  }

  private nowIso(): string {
    return (this.deps.now ? this.deps.now() : new Date()).toISOString();
  }

  private finish(report: ProfilingReport): ProfilingPassResult {
    report.text = profileReportToContextText(report);
    this.reports.push(report);
    if (report.sessionId && this.deps.playtest) {
      const session = this.deps.playtest.getSession(report.sessionId);
      if (session) {
        session.profilingReports ??= [];
        session.profilingReports.push(report);
      }
    }
    const primary = report.diagnostics.find((d) => d.severity === "error") ?? report.diagnostics[0];
    return {
      ok: report.supported || report.source === "read-class-fallback",
      report,
      ...(primary ? { diagnostic: primary } : {}),
    };
  }

  /**
   * Run one profiling pass for `studioId`, optionally attaching the
   * report to a playtest session. Never throws.
   */
  async runPass(input: { studioId: string; sessionId?: string }): Promise<ProfilingPassResult> {
    this.seq += 1;
    const diagnostics: Diagnostic[] = [];
    const rawResults: unknown[] = [];
    const base = {
      id: `profile-${this.seq}`,
      studioId: input.studioId,
      capturedAt: this.nowIso(),
    };
    if (typeof input.studioId !== "string" || input.studioId.length === 0) {
      diagnostics.push({
        code: "PROFILING_NO_STUDIO_ID",
        severity: "error",
        message: "Profiling pass requires a non-empty studio_id.",
        hint: "List sessions (GET /sessions or list_roblox_studios), select one, then run the profiling pass against that studio_id.",
      });
      return this.finish({
        ...base, ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        supported: false, source: "none", hotspots: [],
        summary: { hotspotCount: 0, profileLines: [] },
        rawResults, text: "", diagnostics,
      });
    }

    // Phase 1: helper-advertised candidate profiling tools only.
    const candidates = this.deps.candidates ?? PROFILING_TOOL_CANDIDATES;
    let advertised: readonly string[] | null = null;
    if (this.deps.listToolNames) {
      try {
        advertised = await this.deps.listToolNames();
      } catch (error) {
        diagnostics.push({
          code: "PROFILING_TOOLS_LIST_FAILED",
          severity: "warn",
          message: `Could not list helper tools: ${error instanceof Error ? error.message : String(error)}`,
          hint: "Falling back to read-class evidence only. Check the Studio helper is connected, then retry.",
        });
      }
    }
    const toTry = advertised ? candidates.filter((c) => advertised.includes(c)) : [];
    if (advertised && toTry.length === 0) {
      diagnostics.push({
        code: "PROFILING_UNSUPPORTED",
        severity: "warn",
        message: "The connected Studio helper advertises no profiling/microprofile tool.",
        hint: "Open a MicroProfiler capture in Studio (Ctrl/Cmd+F6, pause on a spike) and re-run; this pass reports read-class console/state evidence meanwhile. Candidate tool names are guesses until the official MCP docs publish one.",
      });
    }
    for (const toolName of toTry) {
      const args: { [key: string]: unknown } = { studio_id: input.studioId };
      try {
        const gated = await this.deps.gate.run(toolName, args, () => this.deps.executor(toolName, args), `Run profiling tool ${toolName} in studio ${input.studioId}`);
        if (!gated.allowed) {
          diagnostics.push(gated.decision.diagnostic as Diagnostic);
          continue;
        }
        rawResults.push(gated.result);
        const hotspots = parseHotspots(gated.result);
        if (hotspots.length > 0) {
          return this.finish(this.buildReport(base, input.sessionId, true, "helper-tool", toolName, hotspots, [], undefined, rawResults, diagnostics));
        }
        diagnostics.push({
          code: "PROFILING_NO_HOTSPOTS",
          severity: "warn",
          message: `Profiling tool "${toolName}" returned no parseable hotspot data.`,
          hint: "The raw result is preserved on the report. If the helper schema differs, update parseHotspots in src/profiling/report.ts.",
        });
      } catch (error) {
        diagnostics.push({
          code: "PROFILING_TOOL_FAILED",
          severity: "warn",
          message: `Profiling tool "${toolName}" failed: ${error instanceof Error ? error.message : String(error)}`,
          hint: "Falling back to read-class evidence. Check the selected studio_id and that Studio is running.",
        });
      }
    }

    // Phase 2: read-class fallback evidence.
    let studioState: unknown;
    let profileLines: string[] = [];
    let fallbackRead = false;
    try {
      const args: { [key: string]: unknown } = { studio_id: input.studioId };
      const gated = await this.deps.gate.run(PROFILING_STUDIO_STATE_TOOL, args, () => this.deps.executor(PROFILING_STUDIO_STATE_TOOL, args));
      if (gated.allowed) {
        studioState = gated.result;
        rawResults.push(gated.result);
        fallbackRead = true;
      } else {
        diagnostics.push(gated.decision.diagnostic as Diagnostic);
      }
    } catch (error) {
      diagnostics.push({
        code: "PROFILING_STATE_READ_FAILED",
        severity: "warn",
        message: `get_studio_state failed: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Check the selected studio_id and Studio state.",
      });
    }
    try {
      const args: { [key: string]: unknown } = { studio_id: input.studioId };
      const gated = await this.deps.gate.run(PLAYTEST_CONSOLE_TOOL, args, () => this.deps.executor(PLAYTEST_CONSOLE_TOOL, args));
      if (gated.allowed) {
        rawResults.push(gated.result);
        profileLines = consoleLinesFrom(gated.result).filter((l) => PROFILE_LINE_PATTERN.test(l));
        fallbackRead = true;
      } else {
        diagnostics.push(gated.decision.diagnostic as Diagnostic);
      }
    } catch (error) {
      diagnostics.push({
        code: "PROFILING_CONSOLE_READ_FAILED",
        severity: "warn",
        message: `get_console_output failed: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Check the selected studio_id and Studio state.",
      });
    }
    if (!advertised) {
      diagnostics.push({
        code: "PROFILING_UNSUPPORTED",
        severity: "warn",
        message: "No helper tool list was available to probe for a profiling tool; report built from read-class evidence only.",
        hint: "Wire listToolNames (broker tools/list) so advertised profiling tools can be tried. Official MCP docs currently publish no dedicated profiling tool.",
      });
    }
    const source = fallbackRead ? "read-class-fallback" : "none";
    if (!fallbackRead) {
      diagnostics.push({
        code: "PROFILING_FAILED",
        severity: "error",
        message: "Profiling pass produced no evidence: no profiling tool answered and both read-class fallback reads failed.",
        hint: "This is a harness failure, not a performance verdict. Check Studio is running with a place open for the studio_id.",
      });
    }
    return this.finish(this.buildReport(base, input.sessionId, false, source, undefined, [], profileLines, studioState, rawResults, diagnostics));
  }

  private buildReport(
    base: { id: string; studioId: string; capturedAt: string },
    sessionId: string | undefined,
    supported: boolean,
    source: ProfilingReport["source"],
    toolUsed: string | undefined,
    hotspots: ProfilingReport["hotspots"],
    profileLines: string[],
    studioState: unknown,
    rawResults: unknown[],
    diagnostics: Diagnostic[],
  ): ProfilingReport {
    const withMs = hotspots.filter((h) => h.exclusiveMs !== undefined || h.inclusiveMs !== undefined || h.selfMs !== undefined);
    const totalMs = withMs.length > 0
      ? withMs.reduce((sum, h) => sum + (h.exclusiveMs ?? h.inclusiveMs ?? h.selfMs ?? 0), 0)
      : undefined;
    const top = hotspots[0];
    const topMs = top ? (top.exclusiveMs ?? top.inclusiveMs ?? top.selfMs) : undefined;
    return {
      ...base,
      ...(sessionId ? { sessionId } : {}),
      supported,
      source,
      ...(toolUsed ? { toolUsed } : {}),
      hotspots,
      summary: {
        hotspotCount: hotspots.length,
        ...(totalMs !== undefined ? { totalMs } : {}),
        ...(top ? { topHotspot: top.name, ...(topMs !== undefined ? { topMs } : {}) } : {}),
        profileLines,
        ...(studioState !== undefined ? { studioState } : {}),
      },
      rawResults,
      text: "",
      diagnostics,
    };
  }
}
