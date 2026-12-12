import type { ToolExecutor } from "../chatTurn";

/**
 * Open Cloud upload/moderation transport (issue #7, research §4.2).
 *
 * Credential-free by construction: uploads go through Studio's official
 * `open_cloud_invoke` tool, so **Studio holds the credentials and scopes**
 * and the companion client never sees an API key. Per-person/per-game
 * permission scopes are surfaced on every job (see
 * {@link OPEN_CLOUD_UPLOAD_SCOPES}) because some scopes can spend/publish.
 *
 * GUESS (unobserved live): the exact `open_cloud_invoke` argument/return
 * schemas are not published (official docs name the tool + permission
 * model, not wire schemas — research §4.2). The production transport
 * below sends `{operation, ...}` argument names mirroring the official
 * 3D-import workflow (triangle check → upload → wait for moderation →
 * insert) and parses results tolerantly (structured fields, JSON text,
 * or plain text). Confirm against live Studio and localise fixes here.
 */

/** Operation-scope labels surfaced per job (capability names, not keys). */
export const OPEN_CLOUD_UPLOAD_SCOPES: readonly string[] = [
  "open_cloud_invoke:upload_model",
  "open_cloud_invoke:get_asset_status",
];

export type ModerationStatus = "pending" | "approved" | "rejected";

export interface OpenCloudUploadInput {
  filePath: string;
  name: string;
  description?: string;
  format: "glb" | "fbx";
  studioId?: string;
}

export interface OpenCloudUploadResult {
  assetId?: string;
  operationId?: string;
  moderationStatus?: ModerationStatus;
  triangleCount?: number;
  scopes: readonly string[];
  raw: unknown;
}

export interface OpenCloudStatusResult {
  status: ModerationStatus | "unknown";
  assetId?: string;
  triangleCount?: number;
  /** Service-provided reason (rejection/limit detail), when present. */
  reason?: string;
  raw: unknown;
}

export interface OpenCloudTransport {
  uploadModel(input: OpenCloudUploadInput): Promise<OpenCloudUploadResult>;
  getAssetStatus(assetId: string, studioId?: string): Promise<OpenCloudStatusResult>;
}

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

function payloadOf(result: unknown): AnyRecord {
  if (typeof result === "string") {
    try {
      return asRecord(JSON.parse(result) as unknown) ?? {};
    } catch {
      return {};
    }
  }
  const rec = asRecord(result);
  if (!rec) return {};
  const structured = asRecord(rec.structuredContent);
  if (structured) return structured;
  if (Array.isArray(rec.content)) {
    for (const item of rec.content) {
      const itemRec = asRecord(item);
      if (itemRec && typeof itemRec.text === "string") {
        try {
          const parsed = asRecord(JSON.parse(itemRec.text) as unknown);
          if (parsed) return parsed;
        } catch {
          // Plain text handled by regex extraction in callers.
        }
      }
    }
  }
  return rec;
}

function textOf(result: unknown): string {
  if (typeof result === "string") return result;
  const rec = asRecord(result);
  if (!rec || !Array.isArray(rec.content)) return "";
  const parts: string[] = [];
  for (const item of rec.content) {
    const itemRec = asRecord(item);
    if (itemRec && typeof itemRec.text === "string") parts.push(itemRec.text);
  }
  return parts.join("\n");
}

function pickStringDeep(rec: AnyRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number") return String(v);
  }
  const nested = asRecord(rec.result) ?? asRecord(rec.data) ?? asRecord(rec.asset);
  if (nested) return pickStringDeep(nested, keys);
  return undefined;
}

function pickNumberDeep(rec: AnyRecord, keys: string[]): number | undefined {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  const nested = asRecord(rec.result) ?? asRecord(rec.data) ?? asRecord(rec.asset);
  if (nested) return pickNumberDeep(nested, keys);
  return undefined;
}

export function parseModerationStatus(
  result: unknown,
): { status: ModerationStatus | "unknown"; reason?: string } {
  const payload = payloadOf(result);
  const rawStatus =
    pickStringDeep(payload, ["moderationStatus", "moderation_status", "status", "state"]) ??
    (/"moderation[_ ]?status"\s*:\s*"([^"]+)"/i.exec(textOf(result))?.[1]) ??
    (/approved|accepted/i.test(textOf(result)) && !/\bpending|waiting|in[ _-]?progress\b/i.test(textOf(result))
      ? "approved"
      : undefined);
  const reason = pickStringDeep(payload, ["reason", "message", "error", "detail"]);
  const normalized = (rawStatus ?? "").toLowerCase();
  const status: ModerationStatus | "unknown" =
    /reject|denied|fail|invalid|violat/.test(normalized)
      ? "rejected"
      : /pending|processing|waiting|moderation|queued|in[ _-]?progress/.test(normalized)
        ? "pending"
        : /approv|accept|complete|success|passed|ready/.test(normalized)
          ? "approved"
          : "unknown";
  return { status, ...(status === "rejected" && reason ? { reason } : {}) };
}

export function parseOpenCloudUploadResult(result: unknown): Omit<OpenCloudUploadResult, "raw"> {
  const payload = payloadOf(result);
  const { status } = parseModerationStatus(result);
  return {
    ...(() => {
      const assetId = pickStringDeep(payload, ["assetId", "asset_id", "assetID"]);
      return assetId ? { assetId } : {};
    })(),
    ...(() => {
      const operationId = pickStringDeep(payload, ["operationId", "operation_id", "jobId", "taskId"]);
      return operationId ? { operationId } : {};
    })(),
    ...(status !== "unknown" ? { moderationStatus: status } : {}),
    ...(() => {
      const triangleCount = pickNumberDeep(payload, ["triangleCount", "triangles", "triangle_count"]);
      return triangleCount !== undefined ? { triangleCount } : {};
    })(),
    scopes: OPEN_CLOUD_UPLOAD_SCOPES,
  };
}

/**
 * Production transport: credential-free `open_cloud_invoke` calls through
 * the Studio broker executor. Polling moderation status is deliberately
 * NOT a re-upload — uploads are permanent owner/group assets, so the
 * pipeline polls this status instead of retrying the upload (research
 * §4.2 BloxBot "poll-don't-retry" pattern).
 */
export class StudioOpenCloudTransport implements OpenCloudTransport {
  constructor(
    private readonly executor: ToolExecutor,
    private readonly defaultStudioId?: () => string | undefined,
  ) {}

  async uploadModel(input: OpenCloudUploadInput): Promise<OpenCloudUploadResult> {
    const studioId = input.studioId ?? this.defaultStudioId?.();
    const raw = await this.executor("open_cloud_invoke", {
      operation: "upload_model",
      filePath: input.filePath,
      file_path: input.filePath,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      format: input.format,
      ...(studioId ? { studio_id: studioId } : {}),
    });
    return { ...parseOpenCloudUploadResult(raw), raw };
  }

  async getAssetStatus(assetId: string, studioId?: string): Promise<OpenCloudStatusResult> {
    const resolvedStudioId = studioId ?? this.defaultStudioId?.();
    const raw = await this.executor("open_cloud_invoke", {
      operation: "get_asset_status",
      assetId,
      asset_id: assetId,
      ...(resolvedStudioId ? { studio_id: resolvedStudioId } : {}),
    });
    const payload = payloadOf(raw);
    const { status, reason } = parseModerationStatus(raw);
    const id = pickStringDeep(payload, ["assetId", "asset_id"]) ?? assetId;
    const triangleCount = pickNumberDeep(payload, ["triangleCount", "triangles", "triangle_count"]);
    return {
      status,
      assetId: id,
      ...(triangleCount !== undefined ? { triangleCount } : {}),
      ...(reason ? { reason } : {}),
      raw,
    };
  }
}
