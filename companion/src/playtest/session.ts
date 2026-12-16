import type { ApprovalGate } from "../approvals";
import { toolResultErrorText, type ToolExecutor } from "../chatTurn";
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

/** Evidence text/line bounds (AC-8/AC-30): never silent, always marked. */
export const MAX_EVIDENCE_TEXT_CHARS = 32768;
export const MAX_EVIDENCE_SERIALIZED_CHARS = 65536;
const MAX_CONSOLE_LINE_CHARS = 500;
const MAX_RETAINED_CONSOLE_CHARS = 16000;
const MAX_RAW_STRING_CHARS = 2000;
const MAX_RAW_ARRAY_ITEMS = 100;
const MAX_RAW_OBJECT_KEYS = 40;
const MAX_RAW_DEPTH = 6;
const MAX_SCREENSHOT_PAYLOAD_CHARS = 1_000_000;

export type PlaytestStatus = "running" | "stopped";
export interface PlaytestEvidence {
  sessionId: string;
  studioId: string;
  /** Fix-loop run number (1-based) when captured by the loop. */
  iteration?: number;
  capturedAt: string;
  captureId: string;
  consoleLines: string[];
  /** Raw `get_console_output` result, preserved for the agent/UI (safe-serialized, secret-redacted). */
  consoleResult: unknown;
  /** Raw `screen_capture` result, preserved for the agent/UI (safe-serialized, secret-redacted). */
  screenshotResult: unknown;
  /** Short printable summary of the screenshot result. */
  screenshotSummary: string;
  /**
   * Prompt-ready text block (`evidenceToContextText`). Chat turns
   * attach this by prepending it to their prompt — chatTurn itself
   * is not modified by the playtest slice.
   */
  text: string;
  /** Whether the console half was captured usable (AC-29). */
  consoleOk?: boolean;
  /** Whether the screenshot half was captured usable (AC-29). */
  screenshotOk?: boolean;
  /** Total console lines before bounding (AC-8 totals). */
  consoleLineTotal?: number;
  /** True when lines/text were truncated (marker is in `text`). */
  truncated?: boolean;
  /** True when control chars were stripped or secrets redacted. */
  sanitized?: boolean;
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

const SECRET_KEY_RE = /(secret|token|password|passwd|api[_-]?key|authorization|credential)/i;

/** Strip ESC sequences + C0/C1 controls (except tab/newline) and redact secrets. */
export function sanitizeEvidenceText(input: string): { text: string; changed: boolean } {
  let changed = false;
  let text = input.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, () => { changed = true; return ""; });
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, () => { changed = true; return ""; });
  text = text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, () => { changed = true; return ""; });
  const before = text;
  text = text
    .replace(/\b([A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/)[^/\s:@]{1,64}:[^/\s@]{1,64}@/g, "$1[REDACTED]@")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, "[REDACTED]")
    .replace(/(\b[A-Za-z0-9_-]{0,32}?(?:password|passwd|secret|token|api[_-]?key|authorization|credential)[A-Za-z0-9_-]{0,32}\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
    .replace(/(\b[A-Za-z0-9_-]{0,32}?(?:password|passwd|secret|token|api[_-]?key|authorization|credential)[A-Za-z0-9_-]{0,32}\s+is\s+)\S+/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b[A-Za-z0-9_-]*?(?:SECRET|PASSWORD)[A-Za-z0-9_-]*\b/gi, "[REDACTED]");
  if (text !== before) changed = true;
  return { text, changed };
}

/** Neutralise forged evidence header lines inside log text (AC-30). */
function escapeForgedHeaders(text: string): string {
  return text
    .replace(/Playtest evidence \(/g, "Playtest evidence [")
    .replace(/Screenshot \(capture_id/g, "Screenshot [capture_id");
}

/**
 * JSON-safe, bounded, secret-redacted copy of an arbitrary payload.
 * Circular refs, BigInt, functions, deep nesting and oversized
 * strings become placeholders — never throws (AC-30).
 */
export function safeEvidenceValue(value: unknown, budget: { remaining: number } = { remaining: 24000 }): unknown {
  const walk = (v: unknown, depth: number, seen: Set<object>): unknown => {
    if (v === null) return null;
    if (typeof v === "string") {
      const clean = sanitizeEvidenceText(v).text;
      if (budget.remaining <= 0) return "[truncated]";
      const limit = Math.min(MAX_RAW_STRING_CHARS, budget.remaining);
      budget.remaining -= Math.min(clean.length, limit);
      return clean.length > limit ? `${clean.slice(0, limit)}…[truncated]` : clean;
    }
    if (typeof v === "number") return Number.isFinite(v) ? v : `[NonFiniteNumber:${String(v)}]`;
    if (typeof v === "boolean") return v;
    if (typeof v === "bigint") return sanitizeEvidenceText(`[BigInt:${v.toString()}]`).text;
    if (v === undefined) return "[undefined]";
    if (typeof v === "function" || typeof v === "symbol") return `[Unserializable:${typeof v}]`;
    if (depth > MAX_RAW_DEPTH) return "[truncated: max depth exceeded]";
    if (seen.has(v as object)) return "[Circular]";
    seen.add(v as object);
    try {
      if (Array.isArray(v)) {
        const out: unknown[] = [];
        const take = Math.min(v.length, MAX_RAW_ARRAY_ITEMS);
        for (let i = 0; i !== take; i += 1) { try { out.push(walk(v[i], depth + 1, seen)); } catch { out.push("[Unserializable]"); } }
        if (v.length > take) out.push(`[truncated: ${v.length - take} item(s) omitted]`);
        return out;
      }
      const rec = asRecord(v);
      if (!rec) return sanitizeEvidenceText(String(v)).text;
      const out: Record<string, unknown> = {};
      let keys: string[];
      try { keys = Object.keys(rec); } catch { return "[Unserializable]"; }
      for (const key of keys.slice(0, MAX_RAW_OBJECT_KEYS)) {
        const cleanKey = escapeForgedHeaders(sanitizeEvidenceText(key).text);
        try { out[cleanKey] = SECRET_KEY_RE.test(key) ? "[REDACTED]" : walk(rec[key], depth + 1, seen); }
        catch { out[cleanKey] = "[Unserializable]"; }
      }
      if (keys.length > MAX_RAW_OBJECT_KEYS) out["[truncated]"] = `${keys.length - MAX_RAW_OBJECT_KEYS} key(s) omitted`;
      return out;
    } finally {
      seen.delete(v as object);
    }
  };
  return walk(value, 0, new Set());
}

function safeJsonString(value: unknown): string {
  try {
    return JSON.stringify(safeEvidenceValue(value)) ?? String(value);
  } catch {
    return "[Unserializable]";
  }
}

function deepFreeze(value: unknown, seen: object[] = []): unknown {
  if (value === null || typeof value !== "object" || seen.includes(value)) return value;
  seen.push(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  Object.freeze(value);
  return value;
}

/** Deep-frozen clone of filed evidence for evaluator consumption (BC-6). */
export function frozenEvidenceClone(evidence: PlaytestEvidence): PlaytestEvidence {
  let clone: PlaytestEvidence;
  try {
    clone = JSON.parse(JSON.stringify(evidence)) as PlaytestEvidence;
  } catch {
    try {
      clone = { ...evidence, consoleLines: [...evidence.consoleLines], consoleResult: safeEvidenceValue(evidence.consoleResult), screenshotResult: safeEvidenceValue(evidence.screenshotResult) };
    } catch {
      clone = { ...evidence, consoleLines: [...evidence.consoleLines] };
    }
  }
  return deepFreeze(clone) as PlaytestEvidence;
}

/** Sanitise one interpolated header/footer field: no newlines, controls, secrets, or forged headers. */
function headerField(value: unknown): string {
  const clean = sanitizeEvidenceText(String(value ?? "")).text;
  return escapeForgedHeaders(clean.replace(/[\r\n\u0000-\u001f\u007f-\u009f]+/g, " ")).trim();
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
    out.push(safeJsonString(rec.structuredContent));
  }
  return out;
}

const CONSOLE_LINE_KEYS = ["lines", "output", "messages", "logs"] as const;

function lineString(line: unknown): string {
  return typeof line === "string" ? line : safeJsonString(line);
}

/**
 * Extract console/log lines from a `get_console_output` result.
 * Accepts plain text, JSON text carrying a lines/output/messages
 * array, or a structured payload; unrecognised shapes degrade to
 * the raw text lines rather than disappearing. A JSON envelope
 * that explicitly carries a line array yields exactly that array —
 * including an empty one (zero-line envelope = zero lines, AC-7).
 */
export function consoleLinesFrom(result: unknown): string[] {
  const rec = asRecord(result);
  if (rec) {
    for (const key of CONSOLE_LINE_KEYS) {
      const value = rec[key];
      if (Array.isArray(value)) return value.map(lineString);
      if (typeof value === "string") return value.split(/\r?\n/).filter((l) => l.length > 0);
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
          const hasLineKey = CONSOLE_LINE_KEYS.some((k) => Array.isArray(parsedRec[k]) || typeof parsedRec[k] === "string");
          const nested = consoleLinesFrom(parsedRec);
          if (hasLineKey || nested.length > 0) {
            lines.push(...nested);
            continue;
          }
        } else if (Array.isArray(parsed)) {
          lines.push(...parsed.map(lineString));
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
  const s = safeJsonString(value);
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/** Prompt-ready evidence block for attaching to a chat/fix prompt. Bounded + truncated-marked (AC-8). */
export function evidenceToContextText(evidence: PlaytestEvidence): string {
  const total = evidence.consoleLineTotal ?? evidence.consoleLines.length;
  const header =
    `Playtest evidence (session ${headerField(evidence.sessionId)}, studio_id ${headerField(evidence.studioId)}` +
    `${evidence.iteration !== undefined ? `, iteration ${headerField(evidence.iteration)}` : ""}, ` +
    `captured ${headerField(evidence.capturedAt)} ):`.replace(" ): ", "):");
  const footer = evidence.screenshotOk === false
    ? `Screenshot evidence is missing/unusable for this capture (capture_id ${headerField(evidence.captureId)})`
    : `Screenshot (capture_id ${headerField(evidence.captureId)}): ${headerField(evidence.screenshotSummary)}`;
  const lines = evidence.consoleOk === false
    ? ["- Console evidence is missing for this capture"]
    : evidence.consoleLines.length > 0
      ? evidence.consoleLines.map((l) => `- ${escapeForgedHeaders(sanitizeEvidenceText(l).text)}`)
      : ["- (no console lines captured)"];
  const sanitizedLine = evidence.sanitized
    ? ["- [sanitized/redacted: control characters stripped and secrets redacted]"]
    : [];
  const shown: string[] = [];
  let used = header.length + footer.length + 64;
  let charTruncated = false;
  for (const line of lines) {
    if (used + line.length + 1 > MAX_EVIDENCE_TEXT_CHARS - 512) { charTruncated = true; break; }
    shown.push(line);
    used += line.length + 1;
  }
  const omittedCount = Math.max(0, total - shown.length);
  const marker = (charTruncated || omittedCount > 0 || evidence.truncated)
    ? `- [truncated: showing ${shown.length} of ${total} console line(s); ${omittedCount} line(s) omitted]`
    : null;
  const out = [header, "Console output:", ...sanitizedLine, ...shown, ...(marker ? [marker] : []), footer].join("\n");
  return out.length > MAX_EVIDENCE_TEXT_CHARS ? out.slice(0, MAX_EVIDENCE_TEXT_CHARS) : out;
}

/** Size estimate for screenshot payloads (capped traversal, cycle-safe). */
function payloadChars(value: unknown): number {
  let total = 0;
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number): void => {
    if (total > MAX_SCREENSHOT_PAYLOAD_CHARS || depth > 8) return;
    if (typeof v === "string") { total += v.length; return; }
    if (v === null || typeof v !== "object") return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { for (const item of v) walk(item, depth + 1); return; }
    for (const item of Object.values(v as AnyRecord)) walk(item, depth + 1);
  };
  walk(value, 0);
  return total;
}

/** Returns a problem description when a screenshot result is malformed/oversized, else null. */
function screenshotProblem(value: unknown): string | null {
  if (value === undefined || value === null) return "screenshot result missing";
  if (payloadChars(value) > MAX_SCREENSHOT_PAYLOAD_CHARS) return "oversized screenshot payload (too large)";
  const rec = asRecord(value);
  if (!rec) return typeof value === "string" && value.length > 0 ? null : "malformed screenshot result";
  const looksValid = (item: unknown): boolean => {
    const itemRec = asRecord(item);
    if (!itemRec) return false;
    if (itemRec.type === "image" && typeof itemRec.data === "string" && itemRec.data.length > 0) return true;
    if (typeof itemRec.data === "string" && itemRec.data.length > 0 && (itemRec.mimeType !== undefined || itemRec.type === undefined)) return true;
    if (typeof itemRec.text === "string") {
      try {
        const parsed = JSON.parse(itemRec.text) as unknown;
        const pRec = asRecord(parsed);
        if (pRec && ("capture_id" in pRec || "captureId" in pRec || "data" in pRec || "image" in pRec)) return true;
      } catch { /* plain text is not screenshot evidence */ }
    }
    return false;
  };
  if (Array.isArray(rec.content) && rec.content.some(looksValid)) return null;
  const structured = asRecord(rec.structuredContent);
  if (structured && ("capture_id" in structured || "captureId" in structured || "data" in structured)) return null;
  if (typeof rec.data === "string" && rec.data.length > 0) return null;
  return "malformed screenshot result (no image data or capture payload)";
}

interface BoundedLines { lines: string[]; total: number; truncated: boolean; sanitized: boolean }

function boundConsoleLines(rawLines: string[]): BoundedLines {
  const total = rawLines.length;
  let sanitized = false;
  let lineTruncated = false;
  const clean = rawLines.map((line) => {
    const s = sanitizeEvidenceText(line);
    if (s.changed) sanitized = true;
    let text = escapeForgedHeaders(s.text);
    if (text.length > MAX_CONSOLE_LINE_CHARS) { lineTruncated = true; text = `${text.slice(0, MAX_CONSOLE_LINE_CHARS)}…[truncated line]`; }
    return text;
  });
  if (total === 0) return { lines: [], total, truncated: false, sanitized };
  // Head+tail sampling under a byte budget so a tail error stays visible (AC-8).
  const chosen = new Map<number, string>();
  let used = 0;
  for (let i = 0; i < clean.length && used < MAX_RETAINED_CONSOLE_CHARS; i += 1) {
    if (used + clean[i]!.length > MAX_RETAINED_CONSOLE_CHARS) break;
    chosen.set(i, clean[i]!); used += clean[i]!.length + 1;
  }
  for (let i = clean.length - 1; i >= 0 && used < MAX_RETAINED_CONSOLE_CHARS; i -= 1) {
    if (chosen.has(i)) continue;
    if (used + clean[i]!.length > MAX_RETAINED_CONSOLE_CHARS) continue;
    chosen.set(i, clean[i]!); used += clean[i]!.length + 1;
  }
  const indices = [...chosen.keys()].sort((a, b) => a - b);
  const lines = indices.map((i) => chosen.get(i)!);
  const truncated = lineTruncated || lines.length < total;
  if (truncated) lines.push(`[truncated: showing ${indices.length} of ${total} console line(s); ${total - indices.length} line(s) omitted]`);
  return { lines, total, truncated, sanitized };
}

export class PlaytestController {
  private readonly deps: PlaytestControllerDeps;
  private readonly sessions: Map<string, PlaytestSession> = new Map();
  private readonly generations: Map<string, number> = new Map();
  private readonly pendingStarts: Map<string, Promise<PlaytestStartResult>> = new Map();
  private readonly pendingStops: Map<string, Promise<PlaytestStopResult>> = new Map();
  private readonly captureLocks = new Map();
  private readonly blockedStudios: Set<string> = new Set();
  private seq = 0;
  private captureSeq = 0;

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

  /** Fix-loop seam: block manual starts for a studio during its fix phase (AC-31). */
  setStudioStartBlocked(studioId: string, blocked: boolean): void {
    if (blocked) this.blockedStudios.add(studioId); else this.blockedStudios.delete(studioId);
  }

  private runningSessionFor(studioId: string): PlaytestSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.studioId === studioId && session.status === "running") return session;
    }
    return undefined;
  }

  private alreadyRunningDiagnostic(session: PlaytestSession): Diagnostic {
    return {
      code: "PLAYTEST_ALREADY_RUNNING",
      severity: "error",
      message: `Playtest session ${session.id} is already running for studio_id "${session.studioId}".`,
      hint: "Stop the running playtest session first, or capture evidence from it; one running playtest per studio_id at a time.",
    };
  }

  private unknownStudioDiagnostic(studioId: unknown): Diagnostic | null {
    if (typeof studioId !== "string" || studioId.trim().length === 0) {
      return {
        code: "UNKNOWN_STUDIO_ID",
        severity: "error",
        message: "Playtest requires a non-empty studio_id.",
        hint: "List sessions (GET /sessions or list_roblox_studios), select one, then start the playtest against that studio_id; never guess an id.",
      };
    }
    let studioIds: readonly string[] | undefined;
    try {
      studioIds = this.deps.listStudioIds?.();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        code: "PLAYTEST_START_FAILED",
        severity: "error",
        message: `Listing Studio sessions failed for studio_id "${studioId}": ${detail}`,
        hint: "Check the broker session registry, then retry the playtest start.",
      };
    }
    if (studioIds && !studioIds.includes(studioId)) {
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
   * Concurrent starts for one studio are single-flight (AC-2): the
   * duplicate is refused coded, exactly one executor start runs.
   */
  async start(input: { studioId: string; scenario?: string }): Promise<PlaytestStartResult> {
    const badStudio = this.unknownStudioDiagnostic(input.studioId);
    if (badStudio) return { ok: false, diagnostic: badStudio };
    if (this.blockedStudios.has(input.studioId)) {
      return {
        ok: false,
        diagnostic: {
          code: "PLAYTEST_FIX_LOOP_IN_PROGRESS",
          severity: "error",
          message: `Playtest start refused for studio_id "${input.studioId}": a fix loop is in its fix phase for this studio.`,
          hint: "Stop the running playtest session first, or wait for the fix loop to finish its fix turn; one running playtest per studio_id at a time.",
        },
      };
    }
    const already = this.runningSessionFor(input.studioId);
    if (already) {
      return { ok: false, session: already, diagnostic: this.alreadyRunningDiagnostic(already) };
    }
    const pending = this.pendingStarts.get(input.studioId);
    if (pending) {
      return {
        ok: false,
        diagnostic: {
          code: "PLAYTEST_ALREADY_RUNNING",
          severity: "error",
          message: `A playtest start is already in flight for studio_id "${input.studioId}".`,
          hint: "Stop the running playtest session first, or capture evidence from it; one running playtest per studio_id at a time.",
        },
      };
    }
    const promise = this.doStart(input);
    this.pendingStarts.set(input.studioId, promise);
    try {
      return await promise;
    } finally {
      if (this.pendingStarts.get(input.studioId) === promise) this.pendingStarts.delete(input.studioId);
    }
  }

  private async doStart(input: { studioId: string; scenario?: string }): Promise<PlaytestStartResult> {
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
      const errorText = toolResultErrorText(gated.result);
      if (errorText !== null) {
        return {
          ok: false,
          diagnostic: {
            code: "PLAYTEST_START_FAILED",
            severity: "error",
            message: `start_stop_play failed for studio_id "${input.studioId}": ${errorText}`,
            hint: "Check the selected studio_id and that Studio is running with a place open, then retry. This is a harness failure, not a playtest verdict.",
          },
        };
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
      this.generations.set(session.id, 1);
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
   * an already-stopped session (no second tool call); concurrent
   * stops are single-flight and share one executor stop (AC-23a);
   * a denied or failed stop leaves the session marked running.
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
    const pending = this.pendingStops.get(sessionId);
    if (pending) return pending;
    const promise = this.doStop(session);
    this.pendingStops.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      if (this.pendingStops.get(sessionId) === promise) this.pendingStops.delete(sessionId);
    }
  }

  private async doStop(session: PlaytestSession): Promise<PlaytestStopResult> {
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
      const errorText = toolResultErrorText(gated.result);
      if (errorText !== null) {
        const diagnostic: Diagnostic = {
          code: "PLAYTEST_STOP_FAILED",
          severity: "error",
          message: `start_stop_play (stop) failed for session ${session.id} (studio_id "${session.studioId}"): ${errorText}`,
          hint: "The session is still marked running; retry stop once Studio is reachable again.",
        };
        session.diagnostics.push(diagnostic);
        return { ok: false, session, diagnostic };
      }
      // Invalidate in-flight captures before flipping state (AC-12/24).
      this.generations.set(session.id, (this.generations.get(session.id) ?? 1) + 1);
      session.status = "stopped";
      session.stoppedAt = this.nowIso();
      return { ok: true, session };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_STOP_FAILED",
        severity: "error",
        message: `start_stop_play (stop) failed for session ${session.id} (studio_id "${session.studioId}"): ${detail}`,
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
   * Captures are bound to the session's run generation: a capture
   * that straddles stop/restart is discarded, never filed (AC-24).
   */
  async captureEvidence(
    sessionId: string,
    options: { captureId?: string; iteration?: number } = {},
  ) {
    const prev = this.captureLocks.get(sessionId) ?? Promise.resolve();
    let release!: (value: unknown) => void;
    const gate = new Promise((resolve) => { release = resolve; });
    const chained = prev.then(() => gate, () => gate);
    this.captureLocks.set(sessionId, chained);
    await prev.catch(() => undefined);
    try {
      return (await this.doCaptureEvidence(sessionId, options)) as PlaytestCaptureResult;
    } finally {
      release(undefined);
      if (this.captureLocks.get(sessionId) === chained) this.captureLocks.delete(sessionId);
    }
  }

  private async doCaptureEvidence(
    sessionId: string,
    options: { captureId?: string; iteration?: number } = {},
  ) {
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
    if (options.captureId !== undefined) {
      const cid = options.captureId as unknown;
      if (typeof cid !== "string" || cid.length === 0 || cid.length > 128 || /[\s\u0000-\u001f\u007f-\u009f]/.test(cid)) {
        const diagnostic: Diagnostic = {
          code: "PLAYTEST_CAPTURE_ID_INVALID",
          severity: "error",
          message: `Invalid captureId for session ${session.id}: capture ids must be 1-128 characters with no whitespace or control characters.`,
          hint: "Use a short capture id of letters, digits, dots, dashes, or underscores (for example ScreenCapture_1).",
        };
        session.diagnostics.push(diagnostic);
        return { ok: false, session, diagnostics: [diagnostic] };
      }
    }
    if (options.iteration !== undefined) {
      const iteration = options.iteration as unknown;
      if (typeof iteration !== "number" || !Number.isInteger(iteration) || iteration < 1) {
        const diagnostic: Diagnostic = {
          code: "PLAYTEST_ITERATION_INVALID",
          severity: "error",
          message: `Invalid iteration label ${String(iteration)} for session ${session.id}: iteration must be an integer >= 1.`,
          hint: "Use a unique positive integer iteration label per capture (1, 2, 3, ...).",
        };
        session.diagnostics.push(diagnostic);
        return { ok: false, session, diagnostics: [diagnostic] };
      }
      if (session.evidence.some((e) => e.iteration === iteration)) {
        const diagnostic: Diagnostic = {
          code: "PLAYTEST_ITERATION_DUPLICATE",
          severity: "error",
          message: `Duplicate iteration label ${iteration} for session ${session.id}: iteration labels must be unique per session.`,
          hint: "Use the next unique positive integer iteration label for this capture.",
        };
        session.diagnostics.push(diagnostic);
        return { ok: false, session, diagnostics: [diagnostic] };
      }
    }
    const resolvedIteration = options.iteration !== undefined ? options.iteration : session.evidence.reduce((max, e) => Math.max(max, e.iteration ?? 0), 0) + 1;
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
    const generation = this.generations.get(session.id) ?? 1;
    const isStale = (): boolean =>
      this.generations.get(session.id) !== generation || session.status !== "running" || this.sessions.get(session.id) !== session;
    const staleResult = (): PlaytestCaptureResult => {
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_NOT_RUNNING",
        severity: "error",
        message: `Playtest session ${session.id} stopped during capture (studio_id "${session.studioId}"); the in-flight capture was discarded, not filed.`,
        hint: "Start the playtest, run the scenario, capture evidence, then stop — in that order.",
      };
      session.diagnostics.push(diagnostic);
      return { ok: false, session, diagnostics: [diagnostic] };
    };
    const diagnostics: Diagnostic[] = [];
    // Assign the default id synchronously so concurrent captures differ (AC-25).
    this.captureSeq += 1;
    const captureId = options.captureId ?? `ScreenCapture_${this.captureSeq}`;
    let consoleResult: unknown;
    let consoleOk = false;
    try {
      const consoleArgs: AnyRecord = { studio_id: session.studioId };
      const gated = await this.deps.gate.run(PLAYTEST_CONSOLE_TOOL, consoleArgs, () =>
        this.deps.executor(PLAYTEST_CONSOLE_TOOL, consoleArgs),
      );
      if (isStale()) return staleResult();
      if (gated.allowed) {
        const errorText = toolResultErrorText(gated.result);
        if (errorText !== null) {
          diagnostics.push({
            code: "PLAYTEST_CONSOLE_CAPTURE_FAILED",
            severity: "warn",
            message: `get_console_output failed for session ${session.id} (studio_id "${session.studioId}"): ${errorText}`,
            hint: "Console evidence is missing for this capture; check the selected studio_id and Studio state.",
          });
        } else {
          consoleResult = gated.result;
          consoleOk = true;
        }
      } else {
        diagnostics.push(gated.decision.diagnostic as Diagnostic);
      }
    } catch (error) {
      diagnostics.push({
        code: "PLAYTEST_CONSOLE_CAPTURE_FAILED",
        severity: "warn",
        message: `get_console_output failed for session ${session.id} (studio_id "${session.studioId}"): ${error instanceof Error ? error.message : String(error)}`,
        hint: "Console evidence is missing for this capture; check the selected studio_id and Studio state.",
      });
    }
    if (isStale()) return staleResult();
    let screenshotResult: unknown;
    let screenshotOk = false;
    let screenshotSummary = "(screenshot missing)";
    try {
      const shotArgs: AnyRecord = { studio_id: session.studioId, capture_id: captureId };
      const gated = await this.deps.gate.run(PLAYTEST_SCREENSHOT_TOOL, shotArgs, () =>
        this.deps.executor(PLAYTEST_SCREENSHOT_TOOL, shotArgs),
      );
      if (isStale()) return staleResult();
      if (gated.allowed) {
        const errorText = toolResultErrorText(gated.result);
        if (errorText !== null) {
          diagnostics.push({
            code: "PLAYTEST_SCREENSHOT_CAPTURE_FAILED",
            severity: "warn",
            message: `screen_capture failed for session ${session.id} (studio_id "${session.studioId}"): ${errorText}`,
            hint: "Screenshot evidence is missing for this capture; check the selected studio_id and Studio state.",
          });
        } else {
          screenshotResult = gated.result;
          screenshotSummary = shortJson(screenshotResult);
          const problem = screenshotProblem(screenshotResult);
          if (problem !== null) {
            diagnostics.push({
              code: problem.includes("oversized") ? "PLAYTEST_SCREENSHOT_OVERSIZED" : "PLAYTEST_SCREENSHOT_INVALID",
              severity: "warn",
              message: `Screenshot evidence is malformed/invalid for session ${session.id} (studio_id "${session.studioId}"): ${problem}.`,
              hint: "Screenshot evidence is missing/unusable for this capture; the console half is retained. Check Studio is running in Play mode.",
            });
          } else {
            screenshotOk = true;
          }
        }
      } else {
        diagnostics.push(gated.decision.diagnostic as Diagnostic);
      }
    } catch (error) {
      diagnostics.push({
        code: "PLAYTEST_SCREENSHOT_CAPTURE_FAILED",
        severity: "warn",
        message: `screen_capture failed for session ${session.id} (studio_id "${session.studioId}"): ${error instanceof Error ? error.message : String(error)}`,
        hint: "Screenshot evidence is missing for this capture; check the selected studio_id and Studio state.",
      });
    }
    if (isStale()) return staleResult();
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
    let evidence: PlaytestEvidence;
    try {
      const bounded = boundConsoleLines(consoleOk ? consoleLinesFrom(consoleResult) : []);
      const budget = { remaining: 24000 };
      evidence = {
        sessionId: session.id,
        studioId: session.studioId,
        iteration: resolvedIteration,
        capturedAt: this.nowIso(),
        captureId,
        consoleLines: bounded.lines,
        consoleResult: consoleOk ? safeEvidenceValue(consoleResult, budget) : undefined,
        screenshotResult: screenshotResult !== undefined ? safeEvidenceValue(screenshotResult, budget) : undefined,
        screenshotSummary,
        text: "",
        consoleOk,
        screenshotOk,
        consoleLineTotal: bounded.total,
        truncated: bounded.truncated,
        sanitized: bounded.sanitized,
      };
      evidence.text = evidenceToContextText(evidence);
      if (evidence.text.length > MAX_EVIDENCE_TEXT_CHARS) evidence.text = evidence.text.slice(0, MAX_EVIDENCE_TEXT_CHARS);
    } catch (error) {
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_CAPTURE_FAILED",
        severity: "error",
        message: `Evidence capture failed for session ${session.id}: assembly failed: ${error instanceof Error ? error.message : String(error)}`,
        hint: "This is a harness failure, not a playtest verdict; the capture was discarded and no evidence was filed.",
      };
      diagnostics.push(diagnostic);
      session.diagnostics.push(...diagnostics);
      return { ok: false, session, diagnostics };
    }
    if (isStale()) return staleResult();
    session.evidence.push(evidence);
    session.diagnostics.push(...diagnostics);
    return { ok: true, session, evidence, diagnostics };
  }
}
