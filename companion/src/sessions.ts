import type { Diagnostic } from "./diagnostics";

/**
 * Studio session registry: normalizes `list_roblox_studios` results into
 * picker data keyed by `studio_id`.
 *
 * The exact result envelope of the official server's
 * `list_roblox_studios` tool could not be observed in this slice (Studio
 * is absent on the dev machine; docs/decisions/001). The parser therefore
 * accepts the plausible MCP result shapes — `content[].text` containing
 * JSON, `structuredContent`, a bare array, or a wrapper object with a
 * `studios`/`sessions`/`results` array — and is unit-tested against all
 * of them plus the stub fixture. Entries without any id field are
 * skipped (never guess a target).
 */

export interface StudioSession {
  studioId: string;
  /** Human-readable label for the picker; falls back to the studio_id. */
  name: string;
  /** Original entry, preserved for display/debug; treated as opaque. */
  raw: RecordEntry;
}

export type RecordEntry = Record<string, unknown>;

const ID_KEYS = ["studio_id", "studioId", "id"] as const;
const NAME_KEYS = ["name", "place_name", "placeName", "game_name", "gameName", "title"] as const;

function pickString(entry: RecordEntry, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = entry[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function asRecord(value: unknown): RecordEntry | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as RecordEntry;
  }
  return null;
}

/** Extract candidate session entries from one already-parsed JSON value. */
function collectFromValue(value: unknown, out: unknown[]): void {
  if (Array.isArray(value)) {
    out.push(...value);
    return;
  }
  const record = asRecord(value);
  if (!record) {
    return;
  }
  for (const key of ["studios", "sessions", "results", "list", "data"]) {
    const nested = record[key];
    if (Array.isArray(nested)) {
      out.push(...nested);
      return;
    }
  }
  // A single session object.
  if (pickString(record, ID_KEYS) !== null) {
    out.push(record);
  }
}

function collectFromText(text: string, out: unknown[], parseErrors: string[]): void {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    return;
  }
  try {
    collectFromValue(JSON.parse(trimmed) as unknown, out);
  } catch (error) {
    parseErrors.push(error instanceof Error ? error.message : String(error));
  }
}

export interface ParsedStudioList {
  sessions: StudioSession[];
  /** Cause when the whole payload is unreadable; null when clean, genuinely empty, or a partial drop with >=1 session kept (see droppedCount). */
  parseError: string | null;
  /** Candidate entries seen before id filtering (shape-drift signal). */
  candidateCount: number;
  /** Candidates dropped for lacking a usable id (duplicates of a kept id are not dropped). */
  droppedCount: number;
  /** True when the MCP result itself reported an error (`isError: true`). */
  isError: boolean;
}

/** Normalize a `tools/call` result (or bare payload) into sessions, preserving any parse/shape cause. */
export function parseStudioListDetailed(result: unknown): ParsedStudioList {
  const candidates: unknown[] = [];
  const parseErrors: string[] = [];
  const texts: string[] = [];
  let sawContent = false;
  collectFromValue(result, candidates);

  const record = asRecord(result);
  const isError = record !== null && record.isError === true;
  if (record) {
    if (record.structuredContent !== undefined) {
      sawContent = true;
      collectFromValue(record.structuredContent, candidates);
    }
    const content = record.content;
    if (Array.isArray(content)) {
      sawContent = true;
      for (const item of content) {
        if (typeof item === "string") {
          if (item.trim().length > 0) texts.push(item.trim());
          collectFromText(item, candidates, parseErrors);
          continue;
        }
        const itemRecord = asRecord(item);
        if (!itemRecord) {
          continue;
        }
        if (typeof itemRecord.text === "string") {
          if (itemRecord.text.trim().length > 0) texts.push(itemRecord.text.trim());
          collectFromText(itemRecord.text, candidates, parseErrors);
        }
        if (itemRecord.structuredContent !== undefined) {
          collectFromValue(itemRecord.structuredContent, candidates);
        }
      }
    }
  }

  const byId = new Map<string, StudioSession>();
  let droppedCount = 0;
  for (const candidate of candidates) {
    const entry = asRecord(candidate);
    if (!entry) {
      droppedCount += 1;
      continue;
    }
    const studioId = pickString(entry, ID_KEYS);
    if (!studioId) {
      droppedCount += 1;
      continue;
    }
    if (byId.has(studioId)) {
      continue;
    }
    byId.set(studioId, {
      studioId,
      name: pickString(entry, NAME_KEYS) ?? studioId,
      raw: entry,
    });
  }
  const sessions = [...byId.values()];
  const hasEmptyList = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.length === 0;
    const rec = asRecord(value);
    if (!rec) return false;
    return ["studios", "sessions", "results", "list", "data"].some(
      (key) => Array.isArray(rec[key]) && (rec[key] as unknown[]).length === 0,
    );
  };
  const genuineEmpty =
    !isError &&
    candidates.length === 0 &&
    (hasEmptyList(result) ||
      (record !== null && hasEmptyList(record.structuredContent)) ||
      texts.some((t) => t === "[]"));
  let parseError: string | null = null;
  if (isError) {
    const detail = texts.length > 0 ? texts.join(" ").slice(0, 300) : "helper reported isError with no readable text";
    parseError = `Session list request failed (isError): ${detail}`;
  } else if (parseErrors.length > 0) {
    parseError = `Session list text was not valid JSON: ${parseErrors[0]}`;
  } else if (droppedCount > 0 && sessions.length === 0) {
    // Whole-payload failure: candidates were present but none usable (e.g.
    // all whitespace-only ids). Not genuine-empty: broker keeps prior registry.
    parseError =
      `Session list payload dropped all ${droppedCount} candidate(s) without a usable studio_id ` +
      `(kept 0 of ${candidates.length} candidate(s); entries had no recognisable studio_id/studioId/id where dropped); ` +
      `no usable session survives, so this is not a genuinely empty session list and previous sessions were kept.`;
  } else if (droppedCount > 0) {
    // Partial drop (TEET-1): >=1 valid session survives. parseError stays null;
    // droppedCount is surfaced by the broker as a warn diagnostic, refresh succeeds.
  } else if (candidates.length === 0 && !genuineEmpty) {
    const detail = texts.length > 0 ? ` (saw text: ${texts.join(" ").slice(0, 200)})` : "";
    parseError =
      `Session list payload was unreadable: no session entries could be read` +
      `${sawContent || texts.length > 0 ? " from the content present" : ""}${detail}; ` +
      `this is not a genuinely empty session list.`;
  }
  return { sessions, parseError, candidateCount: candidates.length, droppedCount, isError };
}

/** Normalize a `tools/call` result (or bare payload) into sessions. */
export function parseStudioList(result: unknown): StudioSession[] {
  return parseStudioListDetailed(result).sessions;
}

export class SessionRegistry {
  private sessions: StudioSession[] = [];
  private selectedStudioId: string | null = null;

  replaceAll(sessions: StudioSession[]): void {
    this.sessions = [...sessions];
    if (
      this.selectedStudioId !== null &&
      !this.sessions.some((s) => s.studioId === this.selectedStudioId)
    ) {
      this.selectedStudioId = null;
    }
  }

  list(): StudioSession[] {
    return [...this.sessions];
  }

  get(studioId: string): StudioSession | undefined {
    return this.sessions.find((s) => s.studioId === studioId);
  }

  /** Returns false (and keeps the previous selection) for an unknown id. */
  select(studioId: string): boolean {
    if (!this.get(studioId)) {
      return false;
    }
    this.selectedStudioId = studioId;
    return true;
  }

  clearSelection(): void {
    this.selectedStudioId = null;
  }

  selectedId(): string | null {
    return this.selectedStudioId;
  }

  selected(): StudioSession | null {
    if (this.selectedStudioId === null) {
      return null;
    }
    return this.get(this.selectedStudioId) ?? null;
  }

  diagnostics(): Diagnostic[] {
    if (this.sessions.length === 0) {
      return [
        {
          code: "NO_SESSIONS",
          severity: "error",
          message: "No open Roblox Studio sessions were reported by Studio MCP.",
          hint: "Open a place in Roblox Studio, enable Studio as MCP server (Assistant > Manage MCP Servers), then refresh. If a place is open but still not listed, restart Studio and refresh.",
        },
      ];
    }
    if (this.sessions.length > 1) {
      const ids = this.sessions.map((s) => s.studioId).join(", ");
      return [
        {
          code: "MULTIPLE_SESSIONS",
          severity: "warn",
          message: `Multiple Studio sessions are open (${ids}). Pick the intended place before any tool call - never guess a studio_id.`,
          hint: "Use the session picker to select the place you mean. MCP tools can reach any place you can open in Studio, so targeting matters.",
        },
      ];
    }
    const only = this.sessions[0] as StudioSession;
    return [
      {
        code: "OK",
        severity: "ok",
        message: `One Studio session open: ${only.studioId} (${only.name}).`,
        hint: "This session is the implicit target; you can still pin it explicitly in the picker.",
      },
    ];
  }
}
