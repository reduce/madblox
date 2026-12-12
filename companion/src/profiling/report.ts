import type { Diagnostic } from "../diagnostics";

/**
 * Structured profiling report (issue #9).
 *
 * The official Studio MCP tool list (Creator Hub, fetched 2026-12-11:
 * https://create.roblox.com/docs/studio/mcp) names NO dedicated
 * profiling/microprofile tool. MicroProfiler analysis via an
 * MCP-connected agent is documented
 * (https://create.roblox.com/docs/performance-optimization/microprofiler)
 * but no tool name or result schema is published. So this module:
 *  - parses hotspot-shaped payloads tolerantly (any array of
 *    {name/label, *Ms, count} objects found in structured content or
 *    JSON text), and
 *  - keeps the raw result on the report so nothing is lost when the
 *    real schema differs from the guess.
 *
 * GUESS (unobserved live): candidate tool names and hotspot field
 * names below. Confirm against a live helper's `tools/list` when
 * Studio is available; the fix is localised to profiling/controller.ts
 * (names) and `parseHotspots` here (fields).
 */

export interface ProfileHotspot {
  name: string;
  category?: string;
  /** Inclusive (total) time in ms, when reported. */
  inclusiveMs?: number;
  /** Exclusive (self) time in ms, when reported. */
  exclusiveMs?: number;
  /** Self time under a `selfMs`/`self_ms` alias, when reported. */
  selfMs?: number;
  count?: number;
}

export type ProfilingReportSource = "helper-tool" | "read-class-fallback" | "none";

export interface ProfilingReport {
  id: string;
  studioId: string;
  /** Playtest session this report was attached to, when given. */
  sessionId?: string;
  capturedAt: string;
  /** True only when a helper-advertised profiling tool returned hotspots. */
  supported: boolean;
  source: ProfilingReportSource;
  /** Candidate tool that produced the hotspots, when supported. */
  toolUsed?: string;
  hotspots: ProfileHotspot[];
  summary: {
    hotspotCount: number;
    /** Sum of exclusiveMs (falling back to inclusiveMs) over hotspots. */
    totalMs?: number;
    topHotspot?: string;
    topMs?: number;
    /** Console lines that looked profile/frame related (fallback path). */
    profileLines: string[];
    /** Raw `get_studio_state` result (fallback path). */
    studioState?: unknown;
  };
  /** Raw tool results, preserved verbatim for the agent/UI. */
  rawResults: unknown[];
  /** Prompt-ready text block (`profileReportToContextText`). */
  text: string;
  diagnostics: Diagnostic[];
}

type AnyRecord = { [key: string]: unknown };

function asRecord(value: unknown): AnyRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const HOTSPOT_ARRAY_KEYS = [
  "hotspots", "functions", "labels", "categories", "tasks", "entries", "results", "profile", "frames",
] as const;

function hotspotFromRecord(rec: AnyRecord): ProfileHotspot | null {
  const name =
    str(rec.name) ?? str(rec.label) ?? str(rec.function) ?? str(rec.functionName) ??
    str(rec.function_name) ?? str(rec.task) ?? str(rec.categoryName) ?? str(rec.category_name);
  if (!name) return null;
  const inclusiveMs = num(rec.inclusiveMs) ?? num(rec.inclusive_ms) ?? num(rec.totalMs) ?? num(rec.total_ms) ?? num(rec.ms) ?? num(rec.timeMs) ?? num(rec.time_ms);
  const exclusiveMs = num(rec.exclusiveMs) ?? num(rec.exclusive_ms);
  const selfMs = num(rec.selfMs) ?? num(rec.self_ms) ?? num(rec.self);
  const count = num(rec.count) ?? num(rec.calls);
  const category = str(rec.category);
  if (inclusiveMs === undefined && exclusiveMs === undefined && selfMs === undefined && count === undefined && !category) {
    return null;
  }
  return {
    name,
    ...(category ? { category } : {}),
    ...(inclusiveMs !== undefined ? { inclusiveMs } : {}),
    ...(exclusiveMs !== undefined ? { exclusiveMs } : {}),
    ...(selfMs !== undefined ? { selfMs } : {}),
    ...(count !== undefined ? { count } : {}),
  };
}

/** Collect hotspot-shaped records from any nested result shape. */
function collectHotspots(value: unknown, out: ProfileHotspot[], depth: number): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        collectHotspots(JSON.parse(trimmed) as unknown, out, depth + 1);
      } catch {
        // Plain text, not JSON — no structured hotspots to parse.
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const rec = asRecord(item);
      const hotspot = rec ? hotspotFromRecord(rec) : null;
      if (hotspot) out.push(hotspot);
      else collectHotspots(item, out, depth + 1);
    }
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  for (const key of HOTSPOT_ARRAY_KEYS) {
    if (Array.isArray(rec[key])) collectHotspots(rec[key], out, depth + 1);
  }
  if (rec.content !== undefined) collectHotspots(rec.content, out, depth + 1);
  if (rec.structuredContent !== undefined) collectHotspots(rec.structuredContent, out, depth + 1);
  if (rec.result !== undefined) collectHotspots(rec.result, out, depth + 1);
  if (typeof rec.text === "string") collectHotspots(rec.text, out, depth + 1);
}

function hotspotMs(h: ProfileHotspot): number {
  return h.exclusiveMs ?? h.inclusiveMs ?? h.selfMs ?? -1;
}

/**
 * Extract hotspot entries from a profiling tool result, of whatever
 * shape. Returns [] when the payload carries no hotspot-shaped data
 * (the "helper does not speak profiling" signal for the controller).
 */
export function parseHotspots(result: unknown): ProfileHotspot[] {
  const out: ProfileHotspot[] = [];
  collectHotspots(result, out, 0);
  return out.sort((a, b) => hotspotMs(b) - hotspotMs(a));
}

/** Prompt-ready evidence block for attaching a report to a chat prompt. */
export function profileReportToContextText(report: ProfilingReport): string {
  const lines = [
    `Profiling report (${report.id}, studio_id ${report.studioId}` +
      `${report.sessionId ? `, session ${report.sessionId}` : ""}, captured ${report.capturedAt}):`,
    `- supported: ${report.supported} (source ${report.source}` +
      `${report.toolUsed ? `, tool ${report.toolUsed}` : ""})`,
  ];
  if (report.summary.topHotspot) {
    lines.push(`- top hotspot: ${report.summary.topHotspot}${report.summary.topMs !== undefined ? ` (${report.summary.topMs}ms)` : ""}`);
  }
  if (report.summary.totalMs !== undefined) lines.push(`- total hotspot ms: ${report.summary.totalMs}`);
  lines.push(`- hotspots (${report.hotspots.length}):`);
  if (report.hotspots.length > 0) {
    for (const h of report.hotspots.slice(0, 20)) {
      const bits = [
        h.exclusiveMs !== undefined ? `exclusive ${h.exclusiveMs}ms` : undefined,
        h.inclusiveMs !== undefined ? `inclusive ${h.inclusiveMs}ms` : undefined,
        h.selfMs !== undefined ? `self ${h.selfMs}ms` : undefined,
        h.count !== undefined ? `count ${h.count}` : undefined,
        h.category ? `category ${h.category}` : undefined,
      ].filter(Boolean);
      lines.push(`  - ${h.name}${bits.length > 0 ? ` (${bits.join(", ")})` : ""}`);
    }
  } else {
    lines.push("  - (no hotspots parsed — see raw results / diagnostics)");
  }
  if (report.summary.profileLines.length > 0) {
    lines.push("- profile-related console lines:");
    for (const line of report.summary.profileLines.slice(0, 20)) lines.push(`  - ${line}`);
  }
  for (const d of report.diagnostics) lines.push(`- [${d.code}] ${d.message}`);
  return lines.join("\n");
}
