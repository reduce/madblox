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
    if (typeof value === "string" && value.length > 0) {
      return value;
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

function collectFromText(text: string, out: unknown[]): void {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    return;
  }
  try {
    collectFromValue(JSON.parse(trimmed) as unknown, out);
  } catch {
    // Not JSON text; ignore. The picker simply shows no session for it.
  }
}

/** Normalize a `tools/call` result (or bare payload) into sessions. */
export function parseStudioList(result: unknown): StudioSession[] {
  const candidates: unknown[] = [];
  collectFromValue(result, candidates);

  const record = asRecord(result);
  if (record) {
    if (record.structuredContent !== undefined) {
      collectFromValue(record.structuredContent, candidates);
    }
    const content = record.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        const itemRecord = asRecord(item);
        if (!itemRecord) {
          continue;
        }
        if (typeof itemRecord.text === "string") {
          collectFromText(itemRecord.text, candidates);
        }
        if (itemRecord.structuredContent !== undefined) {
          collectFromValue(itemRecord.structuredContent, candidates);
        }
      }
    }
  }

  const byId = new Map<string, StudioSession>();
  for (const candidate of candidates) {
    const entry = asRecord(candidate);
    if (!entry) {
      continue;
    }
    const studioId = pickString(entry, ID_KEYS);
    if (!studioId || byId.has(studioId)) {
      continue;
    }
    byId.set(studioId, {
      studioId,
      name: pickString(entry, NAME_KEYS) ?? studioId,
      raw: entry,
    });
  }
  return [...byId.values()];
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
