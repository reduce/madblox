import type { Diagnostic } from "../diagnostics";
import {
  SdkMcpClient,
  type McpClientLike,
  type McpConnectOptions,
} from "../mcpClient";
import {
  BLENDER_MCP_CMD_ENV,
  DEFAULT_BLENDER_TIMEOUT_MS,
  MAX_BLENDER_TIMEOUT_MS,
  resolveBlenderConfig,
  type BlenderSidecarConfig,
} from "./config";

/**
 * Supervisor for the external Blender MCP server (issue #7).
 *
 * The sidecar is a **separate upstream process** spawned over stdio with
 * the official MCP SDK client (same transport as the Studio broker). No
 * GPL/source-available code is linked or copied (decision 004): this
 * module only knows the command line from config, the tool names, and
 * tolerant result parsing.
 *
 * `start`/`health` never throw and never hang: a missing binary, a
 * dead server, or an unresponsive handshake all become diagnostics.
 */

export type BlenderSidecarState =
  | "not_configured"
  | "starting"
  | "ready"
  | "missing"
  | "unhealthy"
  | "stopped";

export interface BlenderHealth {
  ok: boolean;
  state: BlenderSidecarState;
  diagnostics: Diagnostic[];
  tools: string[];
  config: {
    configured: boolean;
    version: string | null;
    releaseUrl: string | null;
    generateTool: string;
    exportTool: string;
  };
}

export interface BlenderGenerateSpec {
  prompt: string;
  name?: string;
  format?: "glb" | "fbx";
  [key: string]: unknown;
}

export interface BlenderGenerateResult {
  filePath?: string;
  triangleCount?: number;
  raw: unknown;
}

export interface BlenderExportResult {
  filePath?: string;
  triangleCount?: number;
  raw: unknown;
}

/** Minimal surface the asset pipeline depends on (fakeable in tests). */
export interface BlenderSidecarLike {
  health(): Promise<BlenderHealth>;
  generate(spec: BlenderGenerateSpec): Promise<BlenderGenerateResult>;
  exportModel(filePath: string, format: "glb" | "fbx"): Promise<BlenderExportResult>;
  close(): Promise<void>;
}

export interface BlenderSidecarDeps {
  config?: BlenderSidecarConfig;
  env?: NodeJS.ProcessEnv;
  /** Test seam; defaults to the SDK stdio client. */
  connect?: (options: McpConnectOptions) => Promise<McpClientLike>;
}

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

function parsePayload(result: unknown): AnyRecord {
  const rec = asRecord(result);
  if (!rec) return {};
  const structured = asRecord(rec.structuredContent);
  if (structured) return structured;
  if (Array.isArray(rec.content)) {
    for (const item of rec.content) {
      const itemRec = asRecord(item);
      if (itemRec && typeof itemRec.text === "string") {
        try {
          const parsed: unknown = JSON.parse(itemRec.text);
          const parsedRec = asRecord(parsed);
          if (parsedRec) return parsedRec;
        } catch {
          // Plain text: fall through to regex extraction below.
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

function pickString(rec: AnyRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

function pickNumber(rec: AnyRecord, keys: string[]): number | undefined {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

const FILE_PATH_RE = /[^\s"']+\.(?:glb|fbx)\b/i;

/** Tolerant extraction of a generated/exported file path + triangle count. */
export function parseBlenderFileResult(result: unknown): {
  filePath?: string;
  triangleCount?: number;
} {
  const payload = parsePayload(result);
  const fromField = pickString(payload, [
    "filePath", "file_path", "path", "exportPath", "export_path",
    "outputFile", "output_file", "outputPath", "output_path", "modelPath",
  ]);
  const text = textOf(result);
  const fromText = FILE_PATH_RE.exec(text)?.[0];
  const nested = asRecord(payload.result) ?? asRecord(payload.model);
  const triangleCount =
    pickNumber(payload, ["triangleCount", "triangles", "triangle_count", "polyCount"]) ??
    (nested ? pickNumber(nested, ["triangleCount", "triangles", "triangle_count"]) : undefined);
  const nestedPath = nested
    ? pickString(nested, ["filePath", "file_path", "path", "exportPath", "outputFile"])
    : undefined;
  const filePath = fromField ?? nestedPath ?? fromText;
  return { ...(filePath ? { filePath } : {}), ...(triangleCount !== undefined ? { triangleCount } : {}) };
}

function isMissingBinaryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|not found|no such file|spawn .* failed/i.test(message);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export class BlenderSidecar implements BlenderSidecarLike {
  readonly config: BlenderSidecarConfig;
  private readonly connectFn: (options: McpConnectOptions) => Promise<McpClientLike>;
  private client: McpClientLike | null = null;
  private tools: string[] = [];
  private stateValue: BlenderSidecarState = "stopped";
  private connectPromise: Promise<BlenderHealth> | null = null;
  private readonly subprocessEnv: NodeJS.ProcessEnv | undefined;

  constructor(deps: BlenderSidecarDeps = {}) {
    const rawConfig = deps.config ?? resolveBlenderConfig(deps.env ?? process.env);
    if (Number.isInteger(rawConfig.timeoutMs) && Number.isFinite(rawConfig.timeoutMs) && rawConfig.timeoutMs > 0 && !(rawConfig.timeoutMs > MAX_BLENDER_TIMEOUT_MS)) {
      this.config = rawConfig;
    } else {
      this.config = {
        ...rawConfig,
        timeoutMs: DEFAULT_BLENDER_TIMEOUT_MS,
        diagnostics: [
          ...rawConfig.diagnostics,
          {
            code: "BLENDER_TIMEOUT_INVALID",
            severity: "warn",
            message: `Blender timeoutMs ${String(rawConfig.timeoutMs)} is not a valid timeout (expected a positive finite number of milliseconds up to ${MAX_BLENDER_TIMEOUT_MS}); falling back to ${DEFAULT_BLENDER_TIMEOUT_MS}ms.`,
            hint: `Omit timeoutMs for the default ${DEFAULT_BLENDER_TIMEOUT_MS}ms, or pass a positive finite number of milliseconds at most ${MAX_BLENDER_TIMEOUT_MS}.`,
          },
        ],
      };
    }
    this.subprocessEnv = deps.env;
    this.connectFn =
      deps.connect ?? ((options) => SdkMcpClient.connect(options));
    if (!this.config.command) this.stateValue = "not_configured";
  }

  get state(): BlenderSidecarState {
    return this.stateValue;
  }

  private healthBody(ok: boolean, diagnostics: Diagnostic[]): BlenderHealth {
    return {
      ok,
      state: this.stateValue,
      diagnostics,
      tools: [...this.tools],
      config: {
        configured: this.config.command !== null,
        version: this.config.version,
        releaseUrl: this.config.releaseUrl,
        generateTool: this.config.generateTool,
        exportTool: this.config.exportTool,
      },
    };
  }

  /** Connect (once) + list tools. Never throws, never hangs. */
  async health(): Promise<BlenderHealth> {
    if (!this.config.command) {
      this.stateValue = "not_configured";
      return this.healthBody(false, [...this.config.diagnostics]);
    }
    if (this.client && this.stateValue === "ready") {
      return this.healthBody(true, [...this.config.diagnostics]);
    }
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.connect();
    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async connect(): Promise<BlenderHealth> {
    this.stateValue = "starting";
    const deadline = Date.now() + this.config.timeoutMs;
    try {
      const client = await this.connectFn({
        command: this.config.command as string,
        args: this.config.args,
        ...(this.subprocessEnv ? { env: this.subprocessEnv } : {}),
        timeoutMs: this.config.timeoutMs,
      });
      // DS-3: handshake + tools/list share ONE outer timeoutMs budget.
      // listTools takes no per-call budget on McpClientLike, so race it
      // against the remaining budget (reject-only; cancellation is DS-4).
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Blender sidecar did not complete its MCP handshake within ${this.config.timeoutMs}ms (tools/list budget exhausted)`,
        );
      }
      this.client = client;
      const tools = await withTimeout(client.listTools(), remainingMs, "tools/list");
      this.tools = tools.map((t) => t.name);
      this.stateValue = "ready";
      const diagnostics: Diagnostic[] = [...this.config.diagnostics];
      for (const needed of [this.config.generateTool, this.config.exportTool]) {
        if (!this.tools.includes(needed)) {
          diagnostics.push({
            code: "BLENDER_TOOL_NOT_FOUND",
            severity: "warn",
            message: `Blender sidecar has no "${needed}" tool (tools: ${this.tools.join(", ") || "none"}).`,
            hint: `Point the generate/export tool config (MADBLOX_BLENDER_GENERATE_TOOL / MADBLOX_BLENDER_EXPORT_TOOL) at a tool this server actually exposes, or install a server version that exposes "${needed}".`,
          });
        }
      }
      return this.healthBody(true, diagnostics);
    } catch (error) {
      this.client = null;
      this.tools = [];
      const missing = isMissingBinaryError(error);
      this.stateValue = missing ? "missing" : "unhealthy";
      const detail = error instanceof Error ? error.message : String(error);
      const diagnostic: Diagnostic = missing
        ? {
            code: "BLENDER_SIDECAR_MISSING",
            severity: "error",
            message: `Blender sidecar command not found: "${this.config.command}" (${detail}).`,
            hint: `Install the pinned upstream Blender MCP server (see MADBLOX_BLENDER_MCP_RELEASE_URL / version config) and set ${BLENDER_MCP_CMD_ENV} to the installed command. Asset generation cannot start without it; nothing was uploaded.`,
          }
        : {
            code: "BLENDER_SIDECAR_NOT_RESPONDING",
            severity: "error",
            message: `Blender sidecar did not complete its MCP handshake within ${this.config.timeoutMs}ms or failed to start (${detail}).`,
            hint: "Check the sidecar command runs standalone (quit any other instance holding its port/add-on), then retry. The failure is reported as a diagnostic — no job hangs waiting on it.",
          };
      return this.healthBody(false, [...this.config.diagnostics, diagnostic]);
    }
  }

  private async requireClient(): Promise<McpClientLike> {
    const health = await this.health();
    if (!health.ok || !this.client) {
      const diag = health.diagnostics[health.diagnostics.length - 1];
      throw new Error(diag ? `${diag.code}: ${diag.message}` : "BLENDER_SIDECAR_UNAVAILABLE");
    }
    return this.client;
  }

  private blenderTimeoutError(label: string, totalMs: number): Error & { code: string } {
    const error = new Error(
      `BLENDER_SIDECAR_TIMEOUT: Blender ${label} timed out after ${totalMs}ms (one outer deadline from operation start; inner budget exhausted).`,
    ) as Error & { code: string };
    error.code = "BLENDER_SIDECAR_TIMEOUT";
    return error;
  }

  // DS-3: ONE outer deadline per generate/export operation, measured from
  // entry (including requireClient/health). The inner SDK timeout receives
  // only the remaining budget; expiry surfaces as a coded timeout.
  private async timedCallTool(
    label: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const totalMs = this.config.timeoutMs;
    const deadline = Date.now() + totalMs;
    try {
      const client = await this.requireClient();
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw this.blenderTimeoutError(label, totalMs);
      return await withTimeout(
        client.callTool(tool, args, { timeoutMs: remainingMs }),
        remainingMs,
        `Blender ${label}`,
      );
    } catch (error) {
      const coded = (error as { code?: unknown } | null)?.code;
      if (typeof coded === "string" && coded.length > 0) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/timed out/i.test(message)) throw this.blenderTimeoutError(label, totalMs);
      throw error;
    }
  }

  async generate(spec: BlenderGenerateSpec): Promise<BlenderGenerateResult> {
    const args: Record<string, unknown> = { prompt: spec.prompt };
    if (spec.name) args.name = spec.name;
    if (spec.format) args.format = spec.format;
    const { prompt: _p, name: _n, format: _f, ...rest } = spec;
    Object.assign(args, rest);
    const raw = await this.timedCallTool("generate", this.config.generateTool, args);
    return { ...parseBlenderFileResult(raw), raw };
  }

  async exportModel(
    filePath: string,
    format: "glb" | "fbx",
  ): Promise<BlenderExportResult> {
    const raw = await this.timedCallTool("export", this.config.exportTool, {
      filePath,
      file_path: filePath,
      format,
    });
    return { ...parseBlenderFileResult(raw), raw };
  }

  /** Clean shutdown of the external process; safe to call repeatedly. */
  async close(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.tools = [];
    this.stateValue = this.config.command ? "stopped" : "not_configured";
    if (client) {
      try {
        // Bounded close (DS-2): reuses the sidecar timeout budget.
        await withTimeout(client.close(), this.config.timeoutMs, "Blender sidecar close");
      } catch {
        // Peer may already be gone (or wedged past the bound); shutdown
        // stays clean either way.
      }
    }
  }
}
