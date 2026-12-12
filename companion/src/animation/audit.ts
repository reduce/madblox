import type { ToolExecutor } from "../chatTurn";
import { PLAYTEST_SCREENSHOT_TOOL } from "../playtest/session";

/**
 * Visual audit capture for animation jobs (issue #8, research §3.5).
 *
 * The reference workflow renders a verified GIF preview from the
 * final frames and reviews it before export/insert. madblox's
 * headless equivalent: capture a *sequence* of still frames through
 * the read-class `screen_capture` Studio tool (same tool/argument
 * shape as the playtest slice — `{ studio_id, capture_id }`, a
 * documented guess localised in playtest/session.ts) and present
 * those frames as audit evidence *before* insertion completes.
 *
 * Capture is read-class: the job service still runs it through the
 * shared ApprovalGate (reads always pass, never prompt), and this
 * adapter never mutates anything. Tests inject a fake
 * {@link AuditCaptureLike}; live Studio/Blender are absent on the
 * dev machine, so no real frame has been observed yet.
 */

export interface AuditFrame {
  index: number;
  captureId: string;
  /** Short printable summary of the raw capture result. */
  summary: string;
  /** Raw `screen_capture` result, preserved for the agent/UI. */
  raw: unknown;
}

export interface AuditCaptureInput {
  jobId: string;
  prompt: string;
  name: string;
  exportedFile?: string;
  assetId?: string;
  studioId?: string;
  frameCount: number;
}

export interface AuditCaptureResult {
  frames: AuditFrame[];
  /** GIF/preview reference rendered by the sidecar, when available. */
  previewRef?: string;
  summary?: string;
}

/** Minimal fakeable audit surface the animation job depends on. */
export interface AuditCaptureLike {
  capture(input: AuditCaptureInput): Promise<AuditCaptureResult>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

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

/** Short one-line summary of a raw capture result (diagnostics/UI). */
export function summarizeCapture(result: unknown): string {
  const text = resultTexts(result).join(" ").replace(/\s+/g, " ").trim();
  if (text.length > 0) return text.slice(0, 300);
  try {
    const json = JSON.stringify(result) ?? "";
    return json.length > 0 ? json.slice(0, 300) : "(empty capture result)";
  } catch {
    return "(unprintable capture result)";
  }
}

export interface ScreenshotAuditCaptureDeps {
  /** Broker-bound executor in production; stub executor in tests. */
  executor: ToolExecutor;
  /** Frames per audit when the job does not specify (default 6). GUESS. */
  defaultFrameCount?: number;
}

/**
 * Default audit capture: one `screen_capture` read per frame, with
 * deterministic capture ids (`anim-audit-<job>-<i>`) so evidence is
 * traceable back to a job. Never throws for a single bad frame —
 * the summary records it — but a zero-frame result is returned as-is
 * for the job service to reject as a capture failure.
 */
export class ScreenshotAuditCapture implements AuditCaptureLike {
  private readonly executor: ToolExecutor;
  private readonly defaultFrameCount: number;

  constructor(deps: ScreenshotAuditCaptureDeps) {
    this.executor = deps.executor;
    this.defaultFrameCount = Math.max(1, deps.defaultFrameCount ?? 6);
  }

  async capture(input: AuditCaptureInput): Promise<AuditCaptureResult> {
    const count = Math.max(1, input.frameCount || this.defaultFrameCount);
    const frames: AuditFrame[] = [];
    for (let i = 0; i < count; i += 1) {
      const captureId = `anim-audit-${input.jobId}-${i}`;
      const raw = await this.executor(PLAYTEST_SCREENSHOT_TOOL, {
        ...(input.studioId ? { studio_id: input.studioId } : {}),
        capture_id: captureId,
      });
      frames.push({ index: i, captureId, summary: summarizeCapture(raw), raw });
    }
    return {
      frames,
      summary: `captured ${frames.length} audit frame(s) via ${PLAYTEST_SCREENSHOT_TOOL}`,
    };
  }
}
