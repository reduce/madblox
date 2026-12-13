import { spawn } from "node:child_process";
import type { Diagnostic } from "./diagnostics";

/**
 * Provider adapters behind one interface (research §4.5, decision 002).
 *
 * Modes:
 *  (a) spawn-user-CLI — spawn the user's own already-installed,
 *      unmodified Claude Code / Codex CLI; that process holds the
 *      user's sign-in. madblox never sees, stores, or replays a
 *      subscription credential (decision 002 mode S; whether driving
 *      a user's CLI under a personal subscription is permitted is
 *      UNKNOWN — no "bring your plan" claims in UI copy).
 *  (b) OpenAI-compatible endpoint — user-supplied base URL + API key
 *      (or no key, for local endpoints) read from process env only.
 *      madblox stores nothing beyond the current process env and never
 *      logs the key.
 *
 * Tests exercise only probe paths and injected fakes — never a real
 * agent turn against a subscription or a real endpoint.
 */

export type ToolArgs = Record<string, unknown>;

export interface ProposedToolCall {
  toolName: string;
  args: ToolArgs;
  summary?: string;
}

export interface ProviderTurnInput {
  prompt: string;
  /** Assembled Explorer selection context (read-class results only). */
  contextText: string;
  selectionRefs: string[];
  availableTools: string[];
  /**
   * Router-selected skill bodies as context text (issue #5), ""/absent
   * when no skill matched. API provider: appended to the system
   * message. Spawn-CLI provider: `skillsText` payload field (the
   * documented system-prompt injection mechanism; installed skills
   * in the CLI's own skills dir are the native-discovery complement).
   */
  skillsText?: string;
  /** Names of the skills in `skillsText`, for logs/debugging. */
  skillNames?: string[];
}

export interface ProviderTurnResult {
  text: string;
  toolCalls: ProposedToolCall[];
}

export interface ProviderProbe {
  ok: boolean;
  version?: string;
  message: string;
  diagnostic?: Diagnostic;
}

export interface AgentProvider {
  readonly id: string;
  probe(): Promise<ProviderProbe>;
  proposeTurn(input: ProviderTurnInput): Promise<ProviderTurnResult>;
}

function probeDiag(code: string, message: string, hint: string): Diagnostic {
  return { code, severity: "error", message, hint };
}

export const DEFAULT_SPAWN_CLI_TIMEOUT_MS = 120000;
export const DEFAULT_OPENAI_TIMEOUT_MS = 60000;

/** DS-7: invalid timeoutMs (<=0/NaN/non-finite) -> default + loud diagnostic. */
function validatedTimeoutMs(
  value: number | undefined,
  fallback: number,
  label: string,
): { timeoutMs: number; diagnostic: Diagnostic | null } {
  if (value === undefined) return { timeoutMs: fallback, diagnostic: null };
  if (Number.isFinite(value) && value > 0) return { timeoutMs: value, diagnostic: null };
  return {
    timeoutMs: fallback,
    diagnostic: {
      code: "PROVIDER_TIMEOUT_INVALID",
      severity: "warn",
      message: `${label} timeoutMs ${String(value)} is not a valid timeout (expected a positive finite number of milliseconds); falling back to ${fallback}ms.`,
      hint: `Omit timeoutMs for the default ${fallback}ms, or pass a positive finite number of milliseconds.`,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Parse provider JSON (whole doc or NDJSON lines) for tool calls. */
function parseToolCallsFromValue(value: unknown): ProposedToolCall[] | null {
  if (Array.isArray(value)) {
    const out: ProposedToolCall[] = [];
    for (const item of value) {
      const parsed = parseToolCallsFromValue(item);
      if (parsed) out.push(...parsed);
    }
    return out.length > 0 ? out : null;
  }
  const rec = asRecord(value);
  if (!rec) return null;
  const direct = rec.toolCalls ?? rec.tool_calls;
  if (Array.isArray(direct)) {
    const out: ProposedToolCall[] = [];
    for (const call of direct) {
      const c = asRecord(call);
      if (!c) continue;
      const fn = asRecord(c.function);
      const toolName = (typeof c.toolName === "string" ? c.toolName : undefined)
        ?? (typeof c.name === "string" ? c.name : undefined)
        ?? (typeof fn?.name === "string" ? fn.name : undefined);
      if (!toolName) continue;
      let args: ToolArgs = {};
      const rawArgs = c.args ?? c.arguments ?? fn?.arguments;
      if (typeof rawArgs === "string") {
        try { args = asRecord(JSON.parse(rawArgs)) ?? {}; } catch { args = {}; }
      } else {
        args = asRecord(rawArgs) ?? {};
      }
      out.push({ toolName, args });
    }
    if (out.length > 0) return out;
  }
  // Claude-style streamed tool_use block / generic nested shapes.
  for (const key of ["content", "message", "delta", "tool_use", "toolUse"]) {
    const parsed = parseToolCallsFromValue(rec[key]);
    if (parsed) return parsed;
  }
  if (typeof rec.name === "string" && (rec.input !== undefined || rec.args !== undefined)) {
    return [{ toolName: rec.name, args: asRecord(rec.input ?? rec.args) ?? {} }];
  }
  return null;
}

function parseProviderOutput(stdout: string): ProviderTurnResult {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "", toolCalls: [] };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rec = asRecord(parsed);
    const text = rec && typeof rec.text === "string" ? rec.text : "";
    return { text, toolCalls: parseToolCallsFromValue(parsed) ?? [] };
  } catch {
    // NDJSON: scan lines for tool-call-shaped objects.
    const calls: ProposedToolCall[] = [];
    const texts: string[] = [];
    for (const line of trimmed.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const v = JSON.parse(t) as unknown;
        const parsed = parseToolCallsFromValue(v);
        if (parsed) calls.push(...parsed);
        const rec = asRecord(v);
        if (rec && typeof rec.text === "string") texts.push(rec.text);
      } catch {
        texts.push(t);
      }
    }
    return { text: texts.join("\n"), toolCalls: calls };
  }
}

// ---------------------------------------------------------------------
// (a) Spawn the user's own CLI.
// ---------------------------------------------------------------------

export type CliKind = "claude_code" | "codex";

export interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type CliRunner = (
  command: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<CliRunResult>;

const OUTPUT_CAP = 256 * 1024;

export function defaultCliRunner(
  command: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    child.on("error", (error) => finish(() => reject(error)));
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.toString("utf8").slice(0, OUTPUT_CAP - stdout.length);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.toString("utf8").slice(0, OUTPUT_CAP - stderr.length);
    });
    child.on("close", (code) => finish(() => resolve({ exitCode: code, stdout, stderr })));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
}

export interface SpawnCliProviderOptions {
  kind: CliKind;
  command?: string;
  env?: NodeJS.ProcessEnv;
  runner?: CliRunner;
  timeoutMs?: number;
  /** Extra args for a turn (probing always uses --version). */
  turnArgs?: string[];
}

/**
 * GUESS (unproven against live CLIs — Studio absent here, and no real
 * subscription turns are run in tests): the turn feeds a JSON payload
 * on stdin and parses JSON/NDJSON tool calls from stdout. The probe
 * path (`--version`) is the part tests verify for real.
 */
export class SpawnCliProvider implements AgentProvider {
  readonly id: string;
  /** Loud fallback notice when a configured timeoutMs was invalid (DS-7). */
  readonly timeoutDiagnostic: Diagnostic | null;
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: CliRunner;
  private readonly timeoutMs: number;
  private readonly turnArgs: string[];

  constructor(options: SpawnCliProviderOptions) {
    this.id = options.kind === "claude_code" ? "spawn-claude-code" : "spawn-codex";
    this.command = options.command ?? (options.kind === "claude_code" ? "claude" : "codex");
    this.env = { ...(options.env ?? process.env) };
    this.runner = options.runner ?? defaultCliRunner;
    const validated = validatedTimeoutMs(options.timeoutMs, DEFAULT_SPAWN_CLI_TIMEOUT_MS, "Spawn CLI provider");
    this.timeoutMs = validated.timeoutMs;
    this.timeoutDiagnostic = validated.diagnostic;
    this.turnArgs = options.turnArgs ?? (options.kind === "claude_code" ? ["-p"] : ["exec"]);
  }

  async probe(): Promise<ProviderProbe> {
    try {
      const run = await this.runner(this.command, ["--version"], "", Math.min(this.timeoutMs, 15000), this.env);
      if (run.exitCode !== 0) {
        return {
          ok: false,
          message: `${this.command} --version exited ${String(run.exitCode)}.`,
          diagnostic: probeDiag("PROVIDER_PROBE_FAILED", `${this.command} --version exited ${String(run.exitCode)}: ${run.stderr.trim().slice(0, 300)}`, "Install/sign in to the CLI yourself (madblox never handles its credentials), then probe again."),
        };
      }
      const version = (run.stdout.trim().split("\n")[0] ?? "").slice(0, 200);
      return { ok: true, version: version || undefined, message: version || `${this.command} responded to --version.` };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `Could not run ${this.command}: ${detail}`,
        diagnostic: probeDiag("PROVIDER_NOT_FOUND", `Could not spawn provider CLI "${this.command}": ${detail}`, "Install the CLI yourself and sign in inside it, or set its command path in config/env. madblox holds no subscription credentials."),
      };
    }
  }

  async proposeTurn(input: ProviderTurnInput): Promise<ProviderTurnResult> {
    // Skills injection for spawn-CLI (issue #5): selected skill bodies
    // ride in the JSON payload as `skillsText` (system-prompt-style
    // context the CLI/agent reads for this turn). Complement: the
    // bundled-pack installer also places skills in the CLI's native
    // skills dir (~/.claude/skills, ~/.codex/skills) for discovery by
    // the CLI itself. GUESS: no live CLI turn has verified either path.
    const payload = JSON.stringify({
      prompt: input.prompt,
      context: input.contextText,
      selection: input.selectionRefs,
      tools: input.availableTools,
      ...(input.skillsText ? { skillsText: input.skillsText, skills: input.skillNames ?? [] } : {}),
      instruction: "Reply with JSON {text, toolCalls:[{toolName, args}]} proposing Studio MCP tool calls. Do not execute anything yourself.",
    });
    const run = await this.runner(this.command, this.turnArgs, payload, this.timeoutMs, this.env);
    if (run.exitCode !== 0) {
      throw new Error(`${this.command} turn exited ${String(run.exitCode)}: ${run.stderr.trim().slice(0, 300)}`);
    }
    return parseProviderOutput(run.stdout);
  }
}

// ---------------------------------------------------------------------
// (b) OpenAI-compatible endpoint (API key or local/no-key), env only.
// ---------------------------------------------------------------------

export const PROVIDER_BASE_URL_ENV = "MADBLOX_PROVIDER_BASE_URL";
export const PROVIDER_API_KEY_ENV = "MADBLOX_PROVIDER_API_KEY";
export const PROVIDER_MODEL_ENV = "MADBLOX_PROVIDER_MODEL";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export function openAiCompatibleFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiCompatibleProvider {
  const baseUrl = env[PROVIDER_BASE_URL_ENV]?.trim() || "http://127.0.0.1:11434/v1";
  const apiKey = env[PROVIDER_API_KEY_ENV]?.trim() || undefined;
  const model = env[PROVIDER_MODEL_ENV]?.trim() || undefined;
  return new OpenAiCompatibleProvider({ baseUrl, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}) });
}

export class OpenAiCompatibleProvider implements AgentProvider {
  readonly id = "openai-compatible";
  /** Loud fallback notice when a configured timeoutMs was invalid (DS-7). */
  readonly timeoutDiagnostic: Diagnostic | null;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly model: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: OpenAiCompatibleOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
    const validated = validatedTimeoutMs(options.timeoutMs, DEFAULT_OPENAI_TIMEOUT_MS, "OpenAI-compatible provider");
    this.timeoutMs = validated.timeoutMs;
    this.timeoutDiagnostic = validated.diagnostic;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private async request(path: string, init: { method: string; body?: unknown }): Promise<{ status: number; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: this.headers(),
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: controller.signal,
      });
      const text = await res.text();
      let body: unknown = null;
      try { body = JSON.parse(text) as unknown; } catch { body = text; }
      return { status: res.status, body };
    } finally {
      clearTimeout(timer);
    }
  }

  async probe(): Promise<ProviderProbe> {
    try {
      const { status, body } = await this.request("/models", { method: "GET" });
      if (status < 200 || status >= 300) {
        return {
          ok: false,
          message: `GET ${this.baseUrl}/models -> HTTP ${status}.`,
          diagnostic: probeDiag("PROVIDER_PROBE_FAILED", `OpenAI-compatible endpoint at ${this.baseUrl} returned HTTP ${status} on /models.`, "Check MADBLOX_PROVIDER_BASE_URL (and MADBLOX_PROVIDER_API_KEY if your endpoint needs one). madblox stores no key beyond process env."),
        };
      }
      const dataRaw = asRecord(body)?.data;
      const first = asRecord(Array.isArray(dataRaw) ? dataRaw[0] : null);
      const version = first && typeof first.id === "string" ? first.id : undefined;
      return { ok: true, ...(version ? { version } : {}), message: `Endpoint ${this.baseUrl} responded on /models.` };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `Could not reach ${this.baseUrl}: ${detail}`,
        diagnostic: probeDiag("PROVIDER_NOT_FOUND", `Could not reach OpenAI-compatible endpoint ${this.baseUrl}: ${detail}`, "Start your local endpoint or fix MADBLOX_PROVIDER_BASE_URL. Keys come from env only and are never stored or logged."),
      };
    }
  }

  async proposeTurn(input: ProviderTurnInput): Promise<ProviderTurnResult> {
    if (!this.model) {
      throw new Error(`No model configured: set ${PROVIDER_MODEL_ENV} for the OpenAI-compatible endpoint.`);
    }
    const { status, body } = await this.request("/chat/completions", {
      method: "POST",
      body: {
        model: this.model,
        messages: [
          { role: "system", content: `You propose Roblox Studio MCP tool calls. Available tools: ${input.availableTools.join(", ")}. Context:\n${input.contextText}${input.skillsText ? `\n\n${input.skillsText}` : ""}` },
          { role: "user", content: input.prompt },
        ],
        tools: input.availableTools.map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } })),
      },
    });
    if (status < 200 || status >= 300) {
      throw new Error(`Chat completions returned HTTP ${status}.`);
    }
    const rec = asRecord(body);
    const choices = Array.isArray(rec?.choices) ? rec.choices : [];
    const message = asRecord(asRecord(choices[0])?.message);
    const text = typeof message?.content === "string" ? message.content : "";
    return { text, toolCalls: parseToolCallsFromValue(message ?? {}) ?? [] };
  }
}

// ---------------------------------------------------------------------
// Fake test double + env selection.
// ---------------------------------------------------------------------

export class FakeProvider implements AgentProvider {
  readonly id = "fake";
  readonly inputs: ProviderTurnInput[] = [];
  private readonly queue: ProviderTurnResult[];

  constructor(responses: ProviderTurnResult[] = []) {
    this.queue = [...responses];
  }

  enqueue(result: ProviderTurnResult): void {
    this.queue.push(result);
  }

  async probe(): Promise<ProviderProbe> {
    return { ok: true, version: "fake-1", message: "Fake provider (test double)." };
  }

  async proposeTurn(input: ProviderTurnInput): Promise<ProviderTurnResult> {
    this.inputs.push(input);
    const next = this.queue.shift();
    if (!next) throw new Error("FakeProvider: no scripted response queued.");
    return next;
  }
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): AgentProvider | null {
  const mode = (env.MADBLOX_PROVIDER_MODE ?? "").trim().toLowerCase();
  switch (mode) {
    case "spawn-claude":
    case "claude_code":
      return new SpawnCliProvider({ kind: "claude_code", ...(env.MADBLOX_CLAUDE_CMD?.trim() ? { command: env.MADBLOX_CLAUDE_CMD.trim() } : {}) });
    case "spawn-codex":
    case "codex":
      return new SpawnCliProvider({ kind: "codex", ...(env.MADBLOX_CODEX_CMD?.trim() ? { command: env.MADBLOX_CODEX_CMD.trim() } : {}) });
    case "openai":
    case "openai-compatible":
      return openAiCompatibleFromEnv(env);
    case "fake":
      return new FakeProvider();
    default:
      return null;
  }
}

export function providerNotConfiguredDiagnostic(): Diagnostic {
  return {
    code: "PROVIDER_NOT_CONFIGURED",
    severity: "error",
    message: "No chat provider configured (MADBLOX_PROVIDER_MODE unset or unknown).",
    hint: "Set MADBLOX_PROVIDER_MODE=spawn-claude|spawn-codex|openai and the matching env vars (see companion/README.md). madblox is user-configured spawn/endpoint only; it holds no subscription credentials.",
  };
}
