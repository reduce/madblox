import type { ApprovalGate } from "../approvals";
import type { ToolExecutor } from "../chatTurn";
import type { ProfilingReport } from "../profiling/report";
import type { Diagnostic } from "../diagnostics";

/**
 * Playtest session control over the broker (issue #4).
 *
 * Wraps the official Studio MCP playtest surface (research §4.1,
 * https://create.roblox.com/docs/studio/mcp):
 *  - `start_stop_play` (write-class) starts/stops a play session for
 *    one `studio_id`;
 *  - `get_console_output` (read-class) returns the Studio output log;
 *  - `screen_capture` (read-class) returns image data for the viewport.
 *
 * Every mutating call goes through the shared {@link ApprovalGate}
 * (`gate.run`), so the configured approval mode gates start/stop
 * exactly like any other write-class tool: `read_only` denies,
 * `approve_edits` asks the callback, `full_auto` allows. This module
 * never forks the gate and never calls the executor for a denied
 * write. Read-class evidence calls go through the same gate (reads
 * always pass and never prompt).
 *
 * Argument-shape guesses (official docs name the tools and state
 * that every call takes `studio_id`, but do not publish schemas):
 * `start_stop_play` takes `{ studio_id, is_start }` and
 * `screen_capture` takes `{ studio_id, capture_id }` — both shapes
 * are taken from secondary dumps of the real server's `tools/list`
 * schemas and are mirrored by the test stub. Confirm against the
 * live helper's `tools/list` when Studio is available and adjust
 * here (one place) if they differ.
 */

export const PLAYTEST_START_TOOL = "start_stop_play";
export const PLAYTEST_CONSOLE_TOOL = "get_console_output";
export const PLAYTEST_SCREENSHOT_TOOL = "screen_capture";

export type PlaytestStatus = "running" | "stopped";

export interface PlaytestEvidence {
  sessionId: string;
  studioId: string;
  /** Fix-loop run number (1-based) when captured by the loop. */
  iteration?: number;
  capturedAt: string;
  captureId: string;
  consoleLines: string[];
  /** Raw `get_console_output` result, preserved for the agent/UI. */
  consoleResult: unknown;
  /** Raw `screen_capture` result, preserved for the agent/UI. */
  screenshotResult: unknown;
  /** Short printable summary of the screenshot result. */
  screenshotSummary: string;
  /**
   * Prompt-ready text block (`evidenceToContextText`). Chat turns
   * attach this by prepending it to their prompt — chatTurn itself
   * is not modified by the playtest slice.
   */
  text: string;
}

export interface PlaytestSession {
  id: string;
  studioId: string;
  status: PlaytestStatus;
  startedAt: string;
  stoppedAt?: string;
  /** Scenario recipe supplied by the caller, when given. */
  scenario?: string;
  evidence: PlaytestEvidence[];
  diagnostics: Diagnostic[];
  /** Profiling reports attached by ProfilingController (#9). */
  profilingReports?: ProfilingReport[];
}

export interface PlaytestStartResult {
  ok: boolean;
  session?: PlaytestSession;
  diagnostic?: Diagnostic;
}

export interface PlaytestStopResult {
  ok: boolean;
  session?: PlaytestSession;
  diagnostic?: Diagnostic;
}

export interface PlaytestCaptureResult {
  ok: boolean;
  session?: PlaytestSession;
  evidence?: PlaytestEvidence;
  diagnostics: Diagnostic[];
}

export interface PlaytestControllerDeps {
  /** Broker-bound executor in production; stub executor in tests. */
  executor: ToolExecutor;
  /** Shared approval gate — start/stop are gated through it. */
  gate: ApprovalGate;
  /**
   * Known studio ids (broker registry). When provided, an unknown
   * id is refused with an `UNKNOWN_STUDIO_ID` diagnostic before the
   * gate or executor is touched. Omit only when ids are validated
   * by the caller.
   */
  listStudioIds?: () => readonly string[];
  /** Clock override for tests. */
  now?: () => Date;
}

type AnyRecord = RecordWrapper;
interface RecordWrapper {
  [key: string]: unknown;
}

function asRecord(value: unknown): AnyRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

/** Text payloads carried by an MCP result, in order. */
function resultTexts(result: unknown): string[] {
  if (typeof result === "string") return [result];
  const rec = asRecord(result);
  if (!rec) return [];
  const out: string[] = [];
  if (Array.isArray(rec.content)) {
    for (const item of rec.content) {
      const itemRec = asRecord(item);
      if (itemRec && typeof itemRec.text === "string") out.push(itemRec.text);
    }
  }
  if (rec.structuredContent !== undefined) {
    try {
      out.push(JSON.stringify(rec.structuredContent));
    } catch {
      out.push(String(rec.structuredContent));
    }
  }
  return out;
}

/**
 * Extract console/log lines from a `get_console_output` result.
 * Accepts plain text, JSON text carrying a lines/output/messages
 * array, or a structured payload; unrecognised shapes degrade to
 * the raw text lines rather than disappearing.
 */
export function consoleLinesFrom(result: unknown): string[] {
  const rec = asRecord(result);
  if (rec) {
    for (const key of ["lines", "output", "messages", "logs"] as const) {
      const value = rec[key];
      if (Array.isArray(value)) {
        return value.map((line) =>
          typeof line === "string" ? line : JSON.stringify(line) ?? String(line),
        );
      }
      if (typeof value === "string") {
        return value.split(/\r?\n/).filter((l) => l.length > 0);
      }
    }
  }
  const lines: string[] = [];
  for (const text of resultTexts(result)) {
    const trimmed = text.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const parsedRec = asRecord(parsed);
        if (parsedRec) {
          const nested = consoleLinesFrom(parsedRec);
          if (nested.length > 0) {
            lines.push(...nested);
            continue;
          }
        } else if (Array.isArray(parsed)) {
          lines.push(
            ...parsed.map((line) =>
              typeof line === "string" ? line : JSON.stringify(line) ?? String(line),
            ),
          );
          continue;
        }
      } catch {
        // Not JSON after all — fall through to plain lines.
      }
    }
    lines.push(...text.split(/\r?\n/).filter((l) => l.length > 0));
  }
  return lines;
}

function shortJson(value: unknown, limit = 600): string {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  } catch {
    s = String(value);
  }
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/** Prompt-ready evidence block for attaching to a chat/fix prompt. */
export function evidenceToContextText(evidence: PlaytestEvidence): string {
  return [
    `Playtest evidence (session ${evidence.sessionId}, studio_id ${evidence.studioId}` +
      `${evidence.iteration !== undefined ? `, iteration ${evidence.iteration}` : ""}, ` +
      `captured ${evidence.capturedAt}):`,
    "Console output:",
    ...(evidence.consoleLines.length > 0
      ? evidence.consoleLines.map((l) => `- ${l}`)
      : ["- (no console lines captured)"]),
    `Screenshot (capture_id ${evidence.captureId}): ${evidence.screenshotSummary}`,
  ].join("\n");
}

export class PlaytestController {
  private readonly deps: PlaytestControllerDeps;
  private readonly sessions: Map<string, PlaytestSession> = new Map();
  private seq = 0;

  constructor(deps: PlaytestControllerDeps) {
    this.deps = deps;
  }

  private nowIso(): string {
    return (this.deps.now ? this.deps.now() : new Date()).toISOString();
  }

  /** Live session record (mutable by the controller only). */
  getSession(sessionId: string): PlaytestSession | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): PlaytestSession[] {
    return [...this.sessions.values()];
  }

  private runningSessionFor(studioId: string): PlaytestSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.studioId === studioId && session.status === "running") return session;
    }
    return undefined;
  }

  private unknownStudioDiagnostic(studioId: unknown): Diagnostic | null {
    if (typeof studioId !== "string" || studioId.length === 0) {
      return {
        code: "UNKNOWN_STUDIO_ID",
        severity: "error",
        message: "Playtest requires a non-empty studio_id.",
        hint: "List sessions (GET /sessions or list_roblox_studios), select one, then start the playtest against that studio_id.",
      };
    }
    if (this.deps.listStudioIds && !this.deps.listStudioIds().includes(studioId)) {
      return {
        code: "UNKNOWN_STUDIO_ID",
        severity: "error",
        message: `No open Studio session with studio_id "${studioId}".`,
        hint: "List sessions (GET /sessions or list_roblox_studios) and pick a current studio_id; never guess an id.",
      };
    }
    return null;
  }

  /**
   * Start a play session for `studioId`. Gated as a write-class
   * `start_stop_play` call through the shared approval gate. Never
   * throws: gate denials and executor failures are diagnostics.
   */
  async start(input: { studioId: string; scenario?: string }): Promise<PlaytestStartResult> {
    const badStudio = this.unknownStudioDiagnostic(input.studioId);
    if (badStudio) return { ok: false, diagnostic: badStudio };
    const already = this.runningSessionFor(input.studioId);
    if (already) {
      return {
        ok: false,
        session: already,
        diagnostic: {
          code: "PLAYTEST_ALREADY_RUNNING",
          severity: "error",
          message: `Playtest session ${already.id} is already running for studio_id "${input.studioId}".`,
          hint: "Stop the running playtest session first, or capture evidence from it; one running playtest per studio_id at a time.",
        },
      };
    }
    const args: AnyRecord = { studio_id: input.studioId, is_start: true };
    try {
      const gated = await this.deps.gate.run(
        PLAYTEST_START_TOOL,
        args,
        () => this.deps.executor(PLAYTEST_START_TOOL, args),
        `Start playtest in studio ${input.studioId}`,
      );
      if (!gated.allowed) {
        return { ok: false, diagnostic: gated.decision.diagnostic as Diagnostic };
      }
      this.seq += 1;
      const session: PlaytestSession = {
        id: `playtest-${this.seq}`,
        studioId: input.studioId,
        status: "running",
        startedAt: this.nowIso(),
        ...(input.scenario ? { scenario: input.scenario } : {}),
        evidence: [],
        profilingReports: [],
        diagnostics: gated.decision.diagnostic ? [gated.decision.diagnostic] : [],
      };
      this.sessions.set(session.id, session);
      return { ok: true, session };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        diagnostic: {
          code: "PLAYTEST_START_FAILED",
          severity: "error",
          message: `start_stop_play failed for studio_id "${input.studioId}": ${detail}`,
          hint: "Check the selected studio_id and that Studio is running with a place open, then retry. This is a harness failure, not a playtest verdict.",
        },
      };
    }
  }

  /**
   * Stop a running play session. Gated like start. Idempotent for
   * an already-stopped session (no second tool call); a denied or
   * failed stop leaves the session marked running so it can retry.
   */
  async stop(sessionId: string): Promise<PlaytestStopResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        ok: false,
        diagnostic: {
          code: "PLAYTEST_SESSION_NOT_FOUND",
          severity: "error",
          message: `No playtest session "${sessionId}".`,
          hint: "List playtest sessions via GET /playtest/status, or start a new playtest first.",
        },
      };
    }
    if (session.status === "stopped") return { ok: true, session };
    const args: AnyRecord = { studio_id: session.studioId, is_start: false };
    try {
      const gated = await this.deps.gate.run(
        PLAYTEST_START_TOOL,
        args,
        () => this.deps.executor(PLAYTEST_START_TOOL, args),
        `Stop playtest ${session.id} in studio ${session.studioId}`,
      );
      if (!gated.allowed) {
        const diagnostic = gated.decision.diagnostic as Diagnostic;
        session.diagnostics.push(diagnostic);
        return { ok: false, session, diagnostic };
      }
      session.status = "stopped";
      session.stoppedAt = this.nowIso();
      return { ok: true, session };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_STOP_FAILED",
        severity: "error",
        message: `start_stop_play (stop) failed for session ${session.id}: ${detail}`,
        hint: "The session is still marked running; retry stop once Studio is reachable again.",
      };
      session.diagnostics.push(diagnostic);
      return { ok: false, session, diagnostic };
    }
  }

  /**
   * Capture structured evidence (console + screenshot) from a
   * running session and attach it to the session record. Read-class
   * calls only, through the same gate. A partial capture (one read
   * failed) still records evidence with a warn diagnostic; both
   * reads failing is `ok: false` with `PLAYTEST_CAPTURE_FAILED`.
   */
  async captureEvidence(
    sessionId: string,
    options: { captureId?: string; iteration?: number } = {},
  ): Promise<PlaytestCaptureResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "PLAYTEST_SESSION_NOT_FOUND",
            severity: "error",
            message: `No playtest session "${sessionId}".`,
            hint: "Start a playtest first (POST /playtest/start), then capture evidence from it.",
          },
        ],
      };
    }
    if (session.status !== "running") {
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_NOT_RUNNING",
        severity: "error",
        message: `Playtest session ${session.id} is not running (status ${session.status}); evidence is captured during play.`,
        hint: "Start the playtest, run the scenario, capture evidence, then stop — in that order.",
      };
      session.diagnostics.push(diagnostic);
      return { ok: false, session, diagnostics: [diagnostic] };
    }
    const diagnostics: Diagnostic[] = [];
    const captureId = options.captureId ?? `ScreenCapture_${session.evidence.length + 1}`;
    let consoleResult: unknown;
    let consoleOk = false;
    try {
      const consoleArgs: AnyRecord = { studio_id: session.studioId };
      const gated = await this.deps.gate.run(PLAYTEST_CONSOLE_TOOL, consoleArgs, () =>
        this.deps.executor(PLAYTEST_CONSOLE_TOOL, consoleArgs),
      );
      if (gated.allowed) {
        consoleResult = gated.result;
        consoleOk = true;
      } else {
        diagnostics.push(gated.decision.diagnostic as Diagnostic);
      }
    } catch (error) {
      diagnostics.push({
        code: "PLAYTEST_CONSOLE_CAPTURE_FAILED",
        severity: "warn",
        message: `get_console_output failed for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Console evidence is missing for this capture; check the selected studio_id and Studio state.",
      });
    }
    let screenshotResult: unknown;
    let screenshotOk = false;
    try {
      const shotArgs: AnyRecord = { studio_id: session.studioId, capture_id: captureId };
      const gated = await this.deps.gate.run(PLAYTEST_SCREENSHOT_TOOL, shotArgs, () =>
        this.deps.executor(PLAYTEST_SCREENSHOT_TOOL, shotArgs),
      );
      if (gated.allowed) {
        screenshotResult = gated.result;
        screenshotOk = true;
      } else {
        diagnostics.push(gated.decision.diagnostic as Diagnostic);
      }
    } catch (error) {
      diagnostics.push({
        code: "PLAYTEST_SCREENSHOT_CAPTURE_FAILED",
        severity: "warn",
        message: `screen_capture failed for session ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Screenshot evidence is missing for this capture; check the selected studio_id and Studio state.",
      });
    }
    if (!consoleOk && !screenshotOk) {
      diagnostics.push({
        code: "PLAYTEST_CAPTURE_FAILED",
        severity: "error",
        message: `Evidence capture failed for session ${session.id}: both console and screenshot reads failed.`,
        hint: "This is a harness failure, not a playtest verdict. Check Studio is running in Play mode for the session's studio_id.",
      });
      session.diagnostics.push(...diagnostics);
      return { ok: false, session, diagnostics };
    }
    const evidence: PlaytestEvidence = {
      sessionId: session.id,
      studioId: session.studioId,
      ...(options.iteration !== undefined ? { iteration: options.iteration } : {}),
      capturedAt: this.nowIso(),
      captureId,
      consoleLines: consoleLinesFrom(consoleResult),
      consoleResult,
      screenshotResult,
      screenshotSummary: shortJson(screenshotResult),
      text: "",
    };
    evidence.text = evidenceToContextText(evidence);
    session.evidence.push(evidence);
    session.diagnostics.push(...diagnostics);
    return { ok: true, session, evidence, diagnostics };
  }
}
