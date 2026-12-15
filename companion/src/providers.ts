import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { parseCommandLine } from "./commandLine";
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
  /** Parse/truncation diagnostics surfaced by the provider (never silent drops). */
  diagnostics?: Diagnostic[];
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

export const MAX_PROVIDER_TIMEOUT_MS = 2147483647;

/** DS-7/DS-1: invalid timeoutMs (non-finite, non-positive, or >2^31-1 — Node would clamp setTimeout to 1ms) -> default + loud diagnostic. */
function validatedTimeoutMs(
  value: number | undefined,
  fallback: number,
  label: string,
): { timeoutMs: number; diagnostic: Diagnostic | null } {
  if (value === undefined) return { timeoutMs: fallback, diagnostic: null };
  if (Number.isInteger(value) && Number.isFinite(value) && value > 0 && !(value > MAX_PROVIDER_TIMEOUT_MS)) return { timeoutMs: value, diagnostic: null };
  return {
    timeoutMs: fallback,
    diagnostic: {
      code: "PROVIDER_TIMEOUT_INVALID",
      severity: "warn",
      message: `${label} timeoutMs ${String(value)} is not a valid timeout (expected a positive finite number of milliseconds up to ${MAX_PROVIDER_TIMEOUT_MS}); falling back to ${fallback}ms.`,
      hint: `Omit timeoutMs for the default ${fallback}ms, or pass a positive finite number of milliseconds at most ${MAX_PROVIDER_TIMEOUT_MS}.`,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

interface ToolCallParseCtx {
  droppedNameless: number;
  invalidCalls: number;
  corrupt: { toolName: string; fragment: string }[];
}

function parseDiagnostics(ctx: ToolCallParseCtx): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (ctx.corrupt.length > 0) {
    const names = [...new Set(ctx.corrupt.map((c) => c.toolName))].join(", ");
    out.push({
      code: "PROVIDER_TOOL_ARGS_INVALID",
      severity: "error",
      message: `Refused provider tool call(s) for ${names}: arguments were corrupt or not a JSON object (raw fragment: ${ctx.corrupt[0]!.fragment}); no arguments were substituted and no tool call from this turn will be executed.`,
      hint: "Re-propose the turn so the provider emits well-formed JSON-object tool arguments; corrupt arguments are never coerced to {} and executed.",
    });
  }
  const dropped = ctx.droppedNameless + ctx.invalidCalls;
  if (dropped > 0) {
    out.push({
      code: "PROVIDER_TOOL_CALL_DROPPED",
      severity: "warn",
      message: `Dropped ${dropped} provider tool call(s) with no resolvable tool name or an invalid call shape (not executed; this drop is not silent).`,
      hint: "Check the provider output format emits a tool name for every call; dropped calls did not run.",
    });
  }
  return out;
}

function fragmentOf(v: unknown): string {
  try { return (JSON.stringify(v) ?? String(v)).slice(0, 120); } catch { return String(v).slice(0, 120); }
}

/** Parse provider JSON (whole doc or NDJSON lines) for tool calls. */
function parseToolCallsFromValue(value: unknown, ctx: ToolCallParseCtx): ProposedToolCall[] | null {
  if (Array.isArray(value)) {
    const out: ProposedToolCall[] = [];
    for (const item of value) {
      const parsed = parseToolCallsFromValue(item, ctx);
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
      if (!c) { ctx.invalidCalls += 1; continue; }
      const fn = asRecord(c.function);
      const toolName = (typeof c.toolName === "string" ? c.toolName : undefined)
        ?? (typeof c.name === "string" ? c.name : undefined)
        ?? (typeof fn?.name === "string" ? fn.name : undefined);
      if (!toolName) { ctx.droppedNameless += 1; continue; }
      let args: ToolArgs | null = null;
      const rawArgs = c.args ?? c.arguments ?? fn?.arguments;
      if (rawArgs === undefined || (typeof rawArgs === "string" && rawArgs.trim() === "")) {
        args = {};
      } else if (typeof rawArgs === "string") {
        try {
          const parsedArgs = asRecord(JSON.parse(rawArgs));
          if (parsedArgs) args = parsedArgs;
          else ctx.corrupt.push({ toolName, fragment: rawArgs.slice(0, 120) });
        } catch {
          ctx.corrupt.push({ toolName, fragment: rawArgs.slice(0, 120) });
        }
      } else {
        const recArgs = asRecord(rawArgs);
        if (recArgs) args = recArgs;
        else ctx.corrupt.push({ toolName, fragment: fragmentOf(rawArgs) });
      }
      if (args) out.push({ toolName, args });
    }
    if (out.length > 0) return out;
  }
  for (const key of ["content", "message", "delta", "tool_use", "toolUse"]) {
    const parsed = parseToolCallsFromValue(rec[key], ctx);
    if (parsed) return parsed;
  }
  if (typeof rec.name === "string" && (rec.input !== undefined || rec.args !== undefined)) {
    const raw = rec.input ?? rec.args;
    const recArgs = asRecord(raw);
    if (recArgs) return [{ toolName: rec.name, args: recArgs }];
    ctx.corrupt.push({ toolName: rec.name, fragment: fragmentOf(raw) });
    return null;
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
    const ctx: ToolCallParseCtx = { droppedNameless: 0, invalidCalls: 0, corrupt: [] };
    const toolCalls = parseToolCallsFromValue(parsed, ctx) ?? [];
    const diagnostics = parseDiagnostics(ctx);
    return { text, toolCalls, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  } catch {
    const calls: ProposedToolCall[] = [];
    const texts: string[] = [];
    const ctx: ToolCallParseCtx = { droppedNameless: 0, invalidCalls: 0, corrupt: [] };
    for (const line of trimmed.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const v = JSON.parse(t) as unknown;
        const parsed = parseToolCallsFromValue(v, ctx);
        if (parsed) calls.push(...parsed);
        const rec = asRecord(v);
        if (rec && typeof rec.text === "string") texts.push(rec.text);
      } catch {
        texts.push(t);
      }
    }
    const diagnostics = parseDiagnostics(ctx);
    return { text: texts.join("\n"), toolCalls: calls, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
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
  timedOut?: boolean;
  /** Timeout fired but the process tree could not be proven dead by the kill deadline. */
  termFailed?: boolean;
  truncated?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
  outputCap?: number;
  signal?: string | null;
}

export type CliRunner = (
  command: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<CliRunResult>;

interface ProcInfo { ppid: number; pgrp: number }

/** Snapshot of /proc pid to {ppid,pgrp} (Linux; empty elsewhere). */
function scanProcessTable(): { [pid: number]: ProcInfo } {
  const table: { [pid: number]: ProcInfo } = {};
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        if (0 > closeParen) continue;
        const fields = stat.slice(closeParen + 2).split(" ");
        const ppid = Number(fields[1]);
        const pgrp = Number(fields[2]);
        if (Number.isInteger(ppid) && Number.isInteger(pgrp)) table[Number(name)] = { ppid, pgrp };
      } catch { /* process exited mid-scan */ }
    }
  } catch { /* no /proc */ }
  return table;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** All descendants of `roots` (BFS over ppid) plus same-pgrp members of each root. */
function collectTreePids(roots: number[], table: { [pid: number]: ProcInfo }): number[] {
  const seen: number[] = [...roots];
  const queue: number[] = [...roots];
  const addPid = (pid: number): void => {
    if (seen.indexOf(pid) === -1) { seen.push(pid); queue.push(pid); }
  };
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const key of Object.keys(table)) {
      const pid = Number(key);
      if (table[pid]!.ppid === current) addPid(pid);
    }
  }
  for (const root of roots) {
    for (const key of Object.keys(table)) {
      const pid = Number(key);
      if (table[pid]!.pgrp === root && seen.indexOf(pid) === -1) seen.push(pid);
    }
  }
  return seen;
}

const OUTPUT_CAP = 256 * 1024;

export function defaultCliRunner(
  command: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let childClosed = false;
    let killTimer: NodeJS.Timeout | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    const treePids: number[] = [];
    const refreshTree = (): number[] => {
      if (child.pid === undefined) return treePids;
      const found = collectTreePids([child.pid, ...treePids], scanProcessTable());
      for (const pid of found) if (treePids.indexOf(pid) === -1) treePids.push(pid);
      return treePids;
    };
    const killTree = (signal: NodeJS.Signals) => {
      refreshTree();
      let groupOk = false;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, signal); groupOk = true; } catch { /* fall through to per-pid kills */ }
      }
      for (const pid of treePids) {
        try { process.kill(pid, signal); } catch { /* already gone */ }
      }
      if (!groupOk) { try { child.kill(signal); } catch { /* already gone */ } }
    };
    const destroyPipes = () => {
      try { child.stdin.destroy(); } catch { /* gone */ }
      try { child.stdout.destroy(); } catch { /* gone */ }
      try { child.stderr.destroy(); } catch { /* gone */ }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(pollTimer);
      fn();
    };
    const resolveTimedOut = (termFailed: boolean) => finish(() => resolve({ exitCode: null, stdout, stderr, timedOut: true, termFailed, truncated: stdoutBytes > OUTPUT_CAP || stderrBytes > OUTPUT_CAP, stdoutBytes, stderrBytes, outputCap: OUTPUT_CAP, signal: "SIGKILL" }));
    const timer = setTimeout(() => {
      timedOut = true;
      refreshTree();
      killTree("SIGTERM");
      killTimer = setTimeout(() => {
        killTree("SIGKILL");
        destroyPipes();
        const killDeadline = Date.now() + 1500;
        const poll = (): void => {
          if (settled) return;
          refreshTree();
          const leaderGone = childClosed || child.pid === undefined || !pidAlive(child.pid);
          const allGone = treePids.every((pid) => (pid === child.pid ? leaderGone : !pidAlive(pid)));
          if (leaderGone && allGone) { destroyPipes(); resolveTimedOut(false); return; }
          if (Date.now() >= killDeadline) { destroyPipes(); resolveTimedOut(true); return; }
          pollTimer = setTimeout(poll, 25);
        };
        pollTimer = setTimeout(poll, 25);
      }, 100);
    }, timeoutMs);
    child.on("error", (error) => finish(() => reject(error)));
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (OUTPUT_CAP > stdout.length) stdout += chunk.toString("utf8").slice(0, OUTPUT_CAP - stdout.length);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (OUTPUT_CAP > stderr.length) stderr += chunk.toString("utf8").slice(0, OUTPUT_CAP - stderr.length);
    });
    child.on("close", (code, signal) => { childClosed = true; if (timedOut) return; finish(() => resolve({ exitCode: code, stdout, stderr, timedOut, truncated: stdoutBytes > OUTPUT_CAP || stderrBytes > OUTPUT_CAP, stdoutBytes, stderrBytes, outputCap: OUTPUT_CAP, signal })); });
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
  /** Extra args for a turn (probing never uses these; it uses --version + a non-billable auth/status subcommand). */
  turnArgs?: string[];
}

/** Trim CRLF/space padding and unquote a quoted command path (spaced paths spawn). */
function normalizeProviderCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const first = trimmed.charAt(0);
  if (first === '"' || first === "'") {
    const parsed = parseCommandLine(trimmed);
    if (parsed.error) {
      throw new Error(`Invalid provider command quoting in MADBLOX_CLAUDE_CMD/MADBLOX_CODEX_CMD: ${parsed.error}`);
    }
    return parsed.parts[0] ?? trimmed;
  }
  return trimmed;
}

/**
 * GUESS (unproven against live CLIs — Studio absent here, and no real
 * subscription turns are run in tests): the turn feeds a JSON payload
 * on stdin and parses JSON/NDJSON tool calls from stdout. The probe
 * path (`--version` + non-billable auth/status, never a turn) is the
 * part tests verify for real.
 */
export class SpawnCliProvider implements AgentProvider {
  readonly id: string;
  /** Loud fallback notice when a configured timeoutMs was invalid (DS-7). */
  readonly timeoutDiagnostic: Diagnostic | null;
  private readonly kind: CliKind;
  private readonly command: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: CliRunner;
  private readonly timeoutMs: number;
  private readonly turnArgs: string[];
  private lastProbeDiagnostic: Diagnostic | null = null;

  constructor(options: SpawnCliProviderOptions) {
    this.kind = options.kind;
    this.id = options.kind === "claude_code" ? "spawn-claude-code" : "spawn-codex";
    this.command = normalizeProviderCommand(options.command ?? (options.kind === "claude_code" ? "claude" : "codex"));
    this.env = { ...(options.env ?? process.env) };
    this.runner = options.runner ?? defaultCliRunner;
    const validated = validatedTimeoutMs(options.timeoutMs, DEFAULT_SPAWN_CLI_TIMEOUT_MS, "Spawn CLI provider");
    this.timeoutMs = validated.timeoutMs;
    this.timeoutDiagnostic = validated.diagnostic;
    this.turnArgs = options.turnArgs ?? (options.kind === "claude_code" ? ["-p"] : ["exec"]);
  }
  private timeoutProbe(context: string, deadlineMs: number): ProviderProbe {
    const msg = `${this.command} ${context} timed out after ${deadlineMs}ms (deadline ${deadlineMs}ms): the CLI did not answer within the deadline (timeout cause: deadline exceeded, process killed).`;
    return { ok: false, message: msg, diagnostic: probeDiag("PROVIDER_TIMEOUT", msg, `Check the CLI is not hung and is signed in (sign in inside the CLI yourself), then probe again within ${deadlineMs}ms. madblox holds no subscription credentials.`) };
  }
  private exitLabel(run: CliRunResult): string {
    if (run.exitCode !== null) return `exited ${run.exitCode}`;
    if (run.signal) return `terminated by signal ${run.signal} with no exit code`;
    return "terminated with no exit code (signal/crash cause unknown)";
  }
  private truncationDiagnostic(run: CliRunResult): Diagnostic {
    const cap = run.outputCap ?? OUTPUT_CAP;
    const received = run.stdoutBytes ?? run.stdout.length;
    return { code: "PROVIDER_OUTPUT_TRUNCATED", severity: "error", message: `${this.command} output hit the ${cap}-byte cap (received ${received} bytes on stdout, cap ${cap} bytes); the output is partial/incomplete and tool calls in the truncated tail may be lost.`, hint: "The truncated output is marked incomplete; re-run with a smaller proposal or raise the provider output cap, then check no call was lost." };
  }

  async probe() {
    const result = await this.probeOnce();
    this.lastProbeDiagnostic = result.ok ? null : (result.diagnostic ?? null);
    return result;
  }

  private async probeOnce() {
    try {
      const run = await this.runner(this.command, ["--version"], "", Math.min(this.timeoutMs, 15000), this.env);
      if (run.termFailed) return { ok: false, message: `${this.command} --version timed out and the process tree could not be proven dead (TERM_FAILED).`, diagnostic: probeDiag("PROVIDER_TERM_FAILED", `${this.command} --version timed out and the process tree could not be proven dead (TERM_FAILED: PROVIDER_TERM_FAILED).`, "Check for orphaned CLI processes, then probe again.") };
      if (run.timedOut) return this.timeoutProbe("--version", Math.min(this.timeoutMs, 15000));
      if (run.exitCode !== 0) {
        const detail0 = `${run.stdout} ${run.stderr}`.trim().slice(0, 300);
        if (/not logged in|sign in|log in|login|unauthor|401|authentication/i.test(detail0)) {
          return { ok: false, message: `${this.command} is present but not signed in.`, diagnostic: probeDiag("PROVIDER_SIGNED_OUT", `${this.command} is installed but signed out: ${detail0}`, `Sign in to the CLI yourself (run the CLI and sign in / login inside it), then probe again. madblox holds no subscription credentials.`) };
        }
        return { ok: false, message: `${this.command} --version ${this.exitLabel(run)}.`, diagnostic: probeDiag("PROVIDER_PROBE_FAILED", `${this.command} --version ${this.exitLabel(run)}: ${detail0}`, "Install/sign in to the CLI yourself (madblox never handles its credentials), then probe again.") };
      }
      const version = (run.stdout.trim().split("\n")[0] ?? "").slice(0, 200);
      // BC-2: non-billable auth/status only — never a model turn (turnArgs).
      const authArgs = this.kind === "claude_code" ? ["auth", "status"] : ["login", "status"];
      const auth = await this.runner(this.command, authArgs, "", Math.min(this.timeoutMs, 15000), this.env);
      if (auth.termFailed) return { ok: false, message: `${this.command} auth check timed out and the process tree could not be proven dead (TERM_FAILED).`, diagnostic: probeDiag("PROVIDER_TERM_FAILED", `${this.command} auth check timed out and the process tree could not be proven dead (TERM_FAILED: PROVIDER_TERM_FAILED).`, "Check for orphaned CLI processes, then probe again.") };
      if (auth.timedOut) return this.timeoutProbe("auth check", Math.min(this.timeoutMs, 15000));
      if (auth.exitCode !== 0) {
        const authDetail = `${auth.stdout} ${auth.stderr}`.trim().slice(0, 300);
        if (/not logged in|sign in|log in|login|unauthor|401|authentication/i.test(authDetail)) {
          return { ok: false, message: `${this.command} is present but not signed in.`, diagnostic: probeDiag("PROVIDER_SIGNED_OUT", `${this.command} is installed but signed out: ${authDetail}`, "Sign in to the CLI yourself (run the CLI and sign in / login inside it), then probe again. madblox holds no subscription credentials.") };
        }
        if (/unknown (?:command|subcommand)|unrecognized|invalid choice|no such (?:command|subcommand)|unsupported subcommand/i.test(authDetail)) {
          return { ok: true, version: version || undefined, message: `${version || `${this.command} responded to --version.`} Auth status unavailable from this CLI build (auth unverified).`, diagnostic: { code: "PROVIDER_AUTH_UNVERIFIED", severity: "warn" as const, message: `${this.command} has no usable auth/status subcommand (${authDetail}); signed-in state is unverified.`, hint: "If turns fail signed-out, sign in inside the CLI yourself (madblox never handles its credentials), then probe again." } };
        }
        return { ok: false, message: `${this.command} auth check ${this.exitLabel(auth)}.`, diagnostic: probeDiag("PROVIDER_PROBE_FAILED", `${this.command} auth check ${this.exitLabel(auth)}: ${authDetail}`, "Verify the CLI is signed in (sign in / login inside the CLI yourself; madblox never handles its credentials), then probe again.") };
      }
      if (run.truncated || auth.truncated) return { ok: true, version: version || undefined, message: version || `${this.command} responded to --version.`, diagnostic: this.truncationDiagnostic(run.truncated ? run : auth) };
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
    if (run.termFailed) {
      const err = new Error(`${this.command} turn timed out after ${this.timeoutMs}ms and the process tree could not be proven dead (TERM_FAILED: PROVIDER_TERM_FAILED); the CLI tree may still be running.`) as Error & { code?: string; endpointHint?: string };
      err.code = "PROVIDER_TERM_FAILED";
      err.endpointHint = "The provider process tree did not die on timeout kill; check for orphaned CLI processes, then retry.";
      throw err;
    }
    if (run.timedOut) {
      const err = new Error(`${this.command} turn timed out after ${this.timeoutMs}ms (deadline ${this.timeoutMs}ms): the CLI did not answer within the deadline (timeout cause: deadline exceeded, process tree proven dead).`) as Error & { code?: string };
      err.code = "PROVIDER_TIMEOUT";
      throw err;
    }
    if (run.exitCode !== 0) {
      const detail = `${run.stdout} ${run.stderr}`.trim().slice(0, 300);
      const signedOut = /not logged in|sign in|log in|login|unauthor|401|authentication/i.test(detail) || this.lastProbeDiagnostic?.code === "PROVIDER_SIGNED_OUT";
      if (signedOut) {
        const err = new Error(`${this.command} turn failed signed-out (PROVIDER_SIGNED_OUT): ${detail || this.lastProbeDiagnostic?.message || "CLI reported not signed in"}`) as Error & { code?: string; endpointHint?: string };
        err.code = "PROVIDER_SIGNED_OUT";
        err.endpointHint = "Sign in to the CLI yourself (run the CLI and sign in / login inside it), then probe again. madblox holds no subscription credentials.";
        throw err;
      }
      throw new Error(`${this.command} turn ${this.exitLabel(run)}: ${run.stderr.trim().slice(0, 300)}`);
    }
    const parsed = parseProviderOutput(run.stdout);
    if (run.truncated) {
      const diag = this.truncationDiagnostic(run);
      return { ...parsed, text: parsed.text ? `${parsed.text}\n[partial output: truncated at the ${run.outputCap ?? OUTPUT_CAP}-byte cap]` : parsed.text, diagnostics: [...(parsed.diagnostics ?? []), diag] };
    }
    return parsed;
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
  headers?: { get(name: string): string | null };
  body?: unknown;
}>;
export const ENDPOINT_BODY_CAP = 256 * 1024;
export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  model?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Env construction only: probe must diagnose a missing model before any turn. */
  modelRequiredAtProbe?: boolean;
  /** Env construction only: baseUrl came from the silent default. */
  baseUrlWasDefaulted?: boolean;
}

export const DEFAULT_OPENAI_BASE_URL = "http://127.0.0.1:11434/v1";

export function openAiCompatibleFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiCompatibleProvider {
  const baseWasDefaulted = !env[PROVIDER_BASE_URL_ENV]?.trim();
  const baseUrl = env[PROVIDER_BASE_URL_ENV]?.trim() || DEFAULT_OPENAI_BASE_URL;
  const apiKey = env[PROVIDER_API_KEY_ENV]?.trim() || undefined;
  const model = env[PROVIDER_MODEL_ENV]?.trim() || undefined;
  return new OpenAiCompatibleProvider({ baseUrl, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}), modelRequiredAtProbe: true, baseUrlWasDefaulted: baseWasDefaulted });
}

interface EndpointError extends Error { code?: string; endpointCode?: string; endpointHint?: string; cause?: unknown }
class DeadlineExceededError extends Error {
  constructor(timeoutMs: number) {
    super(`timed out after ${timeoutMs}ms (deadline ${timeoutMs}ms)`);
    this.name = "DeadlineExceededError";
  }
}

class BodyReadError extends Error {
  readonly bodyPhase = true;
  constructor(detail: string) {
    super(detail);
    this.name = "BodyReadError";
  }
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
  readonly configDiagnostics: Diagnostic[];
  private readonly modelRequiredAtProbe: boolean;
  private readonly baseUrlWasDefaulted: boolean;
  private readonly apiKeyInvalid: boolean;
  private modelCheckDone = false;
  private modelCheckError: Error | null = null;

  constructor(options: OpenAiCompatibleOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey?.trim() || undefined;
    this.apiKeyInvalid = /[\r\n]/.test(this.apiKey ?? "");
    this.model = options.model;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
    const validated = validatedTimeoutMs(options.timeoutMs, DEFAULT_OPENAI_TIMEOUT_MS, "OpenAI-compatible provider");
    this.timeoutMs = validated.timeoutMs;
    this.timeoutDiagnostic = validated.diagnostic;
    this.modelRequiredAtProbe = options.modelRequiredAtProbe ?? false;
    this.baseUrlWasDefaulted = options.baseUrlWasDefaulted ?? false;
    const configDiags: Diagnostic[] = [];
    if (this.baseUrlWasDefaulted) {
      configDiags.push({ code: "PROVIDER_BASE_URL_DEFAULTED", severity: "warn", message: `${PROVIDER_BASE_URL_ENV} is not set; defaulting to ${DEFAULT_OPENAI_BASE_URL} (named here so the target endpoint is never silent).`, hint: `Set ${PROVIDER_BASE_URL_ENV} to the intended OpenAI-compatible base URL (for example http://127.0.0.1:11434/v1) if that default is not your endpoint.` });
    }
    if (!((options.model ?? "").trim())) {
      configDiags.push({ code: "PROVIDER_NOT_CONFIGURED", severity: "error", message: `No model configured: set ${PROVIDER_MODEL_ENV} for the OpenAI-compatible endpoint (model id is missing or blank); diagnosed at probe/startup, before any turn.`, hint: `Set ${PROVIDER_MODEL_ENV} to a model id your endpoint offers, then probe again.` });
    }
    if (this.apiKeyInvalid) {
      configDiags.push({ code: "PROVIDER_API_KEY_INVALID", severity: "error", message: `${PROVIDER_API_KEY_ENV} contains CR/LF characters and was rejected before dispatch (the key value is redacted and never echoed).`, hint: "Remove line breaks from the API key in the environment, then probe again. Keys come from env only and are never stored or logged." });
    }
    this.configDiagnostics = configDiags;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    return h;
  }
  private redactSecrets(text: string): string {
    if (!this.apiKey) return text;
    return text.split(this.apiKey).join("[redacted]");
  }
  private invalidBaseUrl(): boolean {
    try {
      const u = new URL(this.baseUrl);
      return u.protocol !== "http:" && u.protocol !== "https:";
    } catch {
      return true;
    }
  }

  private endpointFailure(error: unknown, aborted: boolean): { code: string; message: string; hint: string } {
    const detail = this.redactSecrets(error instanceof Error ? error.message : String(error));
    const rec = error !== null && typeof error === "object" ? (error as Record<string, string>) : {};
    const causeRec = rec.cause !== null && typeof rec.cause === "object" ? (rec.cause as Record<string, string>) : {};
    const codeText = `${String(rec.code ?? "")} ${String(causeRec.code ?? "")} ${detail}`;
    if (aborted || /abort|timed out|timeout|deadline/i.test(detail)) {
      return { code: "PROVIDER_TIMEOUT", message: `Request to ${this.baseUrl} timed out after ${this.timeoutMs}ms (deadline ${this.timeoutMs}ms): ${detail}`, hint: `The endpoint did not answer within ${this.timeoutMs}ms; raise timeoutMs or check the endpoint is not hung, then retry.` };
    }
    if (/invalid header|header value/i.test(detail)) {
      return { code: "PROVIDER_API_KEY_INVALID", message: `Request to ${this.baseUrl} was refused before dispatch: an invalid header value was detected (API key/header invalid; the key value is redacted and never echoed).`, hint: "Check MADBLOX_PROVIDER_API_KEY for stray whitespace or line breaks (key values are never echoed), then retry." };
    }
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(codeText)) {
      return { code: "PROVIDER_DNS_FAILED", message: `DNS lookup failed for OpenAI-compatible endpoint ${this.baseUrl}: ${detail}`, hint: "Check the hostname in MADBLOX_PROVIDER_BASE_URL resolves in DNS (a DNS/ENOTFOUND failure means the name did not resolve); fix the host name or run the endpoint under a resolvable name. Keys come from env only and are never stored or logged." };
    }
    if (/CERT_|_CERT|certificate|self[- ]signed|unable to verify|ERR_TLS|tls|ssl/i.test(codeText)) {
      return { code: "PROVIDER_TLS_FAILED", message: `TLS certificate failure for OpenAI-compatible endpoint ${this.baseUrl}: ${detail}`, hint: "Check the TLS certificate presented by the endpoint (self-signed, expired, or untrusted chain): install a trusted certificate for that host, or use an http:// base URL for a local endpoint. madblox will not proceed over an unverified TLS connection." };
    }
    return { code: "PROVIDER_NOT_FOUND", message: `Could not reach OpenAI-compatible endpoint ${this.baseUrl}: ${detail}`, hint: "Start your local endpoint or fix MADBLOX_PROVIDER_BASE_URL. Keys come from env only and are never stored or logged." };
  }

  private statusFailure(status: number, retryAfter: string | null, context: string): { code: string; message: string; hint: string } {
    const retryTrimmed = retryAfter ? retryAfter.trim() : "";
    const retryIsSeconds = /^\d+$/.test(retryTrimmed);
    const retryText = retryIsSeconds ? ` (Retry-After: ${retryTrimmed} seconds)` : retryAfter ? " (Retry-After: HTTP-date)" : "";
    if (status === 429 || status === 503) {
      return { code: "PROVIDER_RATE_LIMITED", message: `${context} returned HTTP ${status}${retryText}.`, hint: retryIsSeconds ? `Wait at least Retry-After: ${retryTrimmed} seconds before sending again; madblox made a single attempt and does not retry automatically.` : "The endpoint is rate-limiting or unavailable; wait, then send again. madblox made a single attempt and does not retry automatically." };
    }
    if (status === 401 || status === 403) {
      return { code: "PROVIDER_AUTH_FAILED", message: `${context} returned HTTP ${status}.`, hint: "Check MADBLOX_PROVIDER_API_KEY (and sign in at the endpoint if it requires an account); the endpoint rejected the credentials. Keys come from env only and are never stored or logged." };
    }
    return { code: "PROVIDER_HTTP_FAILED", message: `${context} returned HTTP ${status}.`, hint: "Check MADBLOX_PROVIDER_BASE_URL points at a running OpenAI-compatible endpoint and review the endpoint's own logs for this status." };
  }

  private withFailure(failure: { code: string; message: string; hint: string }, cause?: unknown): Error {
    const err = new Error(failure.message) as EndpointError;
    err.code = failure.code;
    err.endpointCode = failure.code;
    err.endpointHint = failure.hint;
    if (cause !== undefined) err.cause = cause;
    return err;
  }

  private async request(path: string, init: { method: string; body?: unknown }) {
    if (this.invalidBaseUrl()) {
      throw this.withFailure({ code: "PROVIDER_INVALID_BASE_URL", message: `Invalid base URL "${this.baseUrl}": expected a valid http(s) base URL.`, hint: "Set MADBLOX_PROVIDER_BASE_URL to a valid http(s) base URL (for example http://127.0.0.1:11434/v1)." });
    }
    if (this.apiKeyInvalid) {
      throw this.withFailure({ code: "PROVIDER_API_KEY_INVALID", message: `${PROVIDER_API_KEY_ENV} contains CR/LF characters and was rejected before dispatch (invalid API key/header; the key value is redacted and never echoed).`, hint: "Remove line breaks from the API key in the environment, then probe again. Keys come from env only and are never stored or logged." });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const abortPromise = (async () => {
      await new Promise((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      });
      throw new DeadlineExceededError(this.timeoutMs);
    })();
    abortPromise.catch(() => undefined);
    try {
      const fetchPromise = this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: this.headers(),
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: controller.signal,
      });
      const res = await Promise.race([fetchPromise, abortPromise]);
      if (controller.signal.aborted) throw new DeadlineExceededError(this.timeoutMs);
      const retryAfter = res.headers?.get("retry-after") ?? null;
      const contentType = res.headers?.get("content-type") ?? null;
      const truncatedFailure = (seen: number) => this.withFailure({ code: "PROVIDER_OUTPUT_TRUNCATED", message: `Endpoint response body exceeded the ${ENDPOINT_BODY_CAP}-byte cap (seen ${seen} bytes, cap ${ENDPOINT_BODY_CAP} bytes) at ${this.baseUrl}${path}; the body was aborted and discarded, not buffered whole.`, hint: `The endpoint returned an oversized body past the ${ENDPOINT_BODY_CAP}-byte cap; check the endpoint/base URL is an OpenAI-compatible service returning bounded JSON, then retry.` });
      const contentLength = Number(res.headers?.get("content-length") ?? "");
      if (Number.isFinite(contentLength) && contentLength > ENDPOINT_BODY_CAP) throw truncatedFailure(contentLength);
      let text = "";
      type ReaderLike = { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel?: (reason?: unknown) => unknown };
      const bodyRec = res.body !== null && typeof res.body === "object" ? (res.body as { getReader?: unknown }) : null;
      const reader: ReaderLike | null = typeof bodyRec?.getReader === "function" ? (bodyRec.getReader as () => ReaderLike).call(bodyRec) : null;
      if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          let part: { done: boolean; value?: Uint8Array };
          try {
            part = await Promise.race([reader.read(), abortPromise]);
          } catch (readError) {
            if (readError instanceof DeadlineExceededError) throw readError;
            throw new BodyReadError(readError instanceof Error ? readError.message : String(readError));
          }
          if (part.done) break;
          const value = part.value ?? new Uint8Array(0);
          total += value.length;
          if (total > ENDPOINT_BODY_CAP) {
            try { controller.abort(); } catch { /* ignore */ }
            try { await reader.cancel?.(); } catch { /* ignore */ }
            throw truncatedFailure(total);
          }
          chunks.push(value);
        }
        text = Buffer.concat(chunks).toString("utf8");
      } else {
        try {
          text = await Promise.race([res.text(), abortPromise]);
        } catch (readError) {
          if (readError instanceof DeadlineExceededError) throw readError;
          throw new BodyReadError(readError instanceof Error ? readError.message : String(readError));
        }
        if (text.length > ENDPOINT_BODY_CAP) throw truncatedFailure(text.length);
      }
      if (controller.signal.aborted) throw new DeadlineExceededError(this.timeoutMs);
      let body: unknown = null;
      let jsonOk = true;
      try { body = JSON.parse(text) as unknown; } catch { body = text; jsonOk = false; }
      return { status: res.status, body, retryAfter, contentType, jsonOk, snippet: text.slice(0, 200) };
    } catch (error) {
      if ((error as EndpointError)?.endpointCode === "PROVIDER_OUTPUT_TRUNCATED") throw error;
      if ((error as EndpointError)?.endpointCode === "PROVIDER_API_KEY_INVALID") throw error;
      if (controller.signal.aborted) throw this.withFailure(this.endpointFailure(error, true), error);
      if (error instanceof BodyReadError) {
        const detail = this.redactSecrets(error instanceof Error ? error.message : String(error));
        throw this.withFailure({ code: "PROVIDER_BAD_RESPONSE", message: `OpenAI-compatible endpoint at ${this.baseUrl}${path} returned a malformed or truncated response body that could not be read (${detail}); nothing was invented from it.`, hint: `Check ${PROVIDER_BASE_URL_ENV} points at a well-formed OpenAI-compatible endpoint (chunked/length framing errors are named here, not collapsed to reachability failures).` }, error);
      }
      throw this.withFailure(this.endpointFailure(error, controller.signal.aborted), error);
    } finally {
      clearTimeout(timer);
    }
  }

  async probe(): Promise<ProviderProbe> {
    if (this.modelRequiredAtProbe && !((this.model ?? "").trim())) {
      const diag = this.configDiagnostics.find((d) => d.code === "PROVIDER_NOT_CONFIGURED") ?? { code: "PROVIDER_NOT_CONFIGURED", severity: "error" as const, message: `No model configured: set ${PROVIDER_MODEL_ENV} for the OpenAI-compatible endpoint.`, hint: `Set ${PROVIDER_MODEL_ENV} to a model id your endpoint offers, then probe again.` };
      const extra = this.baseUrlWasDefaulted ? ` ${PROVIDER_BASE_URL_ENV} is also unset and defaults to ${DEFAULT_OPENAI_BASE_URL}.` : "";
      return { ok: false, message: diag.message + extra, diagnostic: { ...diag, message: diag.message + extra } };
    }
    try {
      const res = await this.request("/models", { method: "GET" });
      const { status, body, retryAfter, contentType, jsonOk, snippet } = res;
      if (Math.floor(status / 100) !== 2) {
        const failure = this.statusFailure(status, retryAfter, `OpenAI-compatible endpoint at ${this.baseUrl} on /models`);
        return {
          ok: false,
          message: `GET ${this.baseUrl}/models -> HTTP ${status}.`,
          diagnostic: probeDiag("PROVIDER_PROBE_FAILED", failure.message, failure.hint),
        };
      }
      if (!jsonOk) {
        const msg = `OpenAI-compatible endpoint at ${this.baseUrl}/models returned HTTP ${status} with a non-JSON body (content-type: ${contentType ?? "unknown"}; body snippet: ${snippet}).`;
        return { ok: false, message: msg, diagnostic: probeDiag("PROVIDER_BAD_RESPONSE", msg, `Check ${PROVIDER_BASE_URL_ENV} points at an OpenAI-compatible endpoint (not a login/proxy page); the endpoint must answer /models with JSON.`) };
      }
      const dataRaw = asRecord(body)?.data;
      if (Array.isArray(dataRaw)) {
        const ids: string[] = [];
        for (const entry of dataRaw) {
          const rec = asRecord(entry);
          if (rec && typeof rec.id === "string") ids.push(rec.id);
        }
        const configured = (this.model ?? "").trim();
        if (ids.length === 0 || (configured && !ids.includes(configured))) {
          const msg = `OpenAI-compatible endpoint at ${this.baseUrl} on /models does not offer the configured model "${configured || "(none configured)"}" (offered models: ${ids.join(", ") || "none"}); the configured model is not offered / not listed by the endpoint.`;
          return { ok: false, message: msg, diagnostic: probeDiag("PROVIDER_MODEL_NOT_OFFERED", msg, `Set ${PROVIDER_MODEL_ENV} to a model id the endpoint offers, then probe again.`) };
        }
        this.modelCheckDone = true;
        this.modelCheckError = null;
      }
      const first = asRecord(Array.isArray(dataRaw) ? dataRaw[0] : null);
      const version = first ? (typeof first.id === "string" ? first.id : undefined) : undefined;
      const defaultDiag = this.baseUrlWasDefaulted ? this.configDiagnostics.find((d) => d.code === "PROVIDER_BASE_URL_DEFAULTED") : undefined;
      return { ok: true, ...(version ? { version } : {}), message: `Endpoint ${this.baseUrl} responded on /models.`, ...(defaultDiag ? { diagnostic: defaultDiag } : {}) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const tagged = error as EndpointError;
      const code = typeof tagged?.endpointCode === "string" ? tagged.endpointCode : "PROVIDER_NOT_FOUND";
      const hint = typeof tagged?.endpointHint === "string" ? tagged.endpointHint : "Start your local endpoint or fix MADBLOX_PROVIDER_BASE_URL. Keys come from env only and are never stored or logged.";
      return {
        ok: false,
        message: detail,
        diagnostic: probeDiag(code, detail, hint),
      };
    }
  }
  // Best-effort offered-model check before dispatch: refuse by name when the
  // endpoint's model list does not offer the configured id (or offers none).
  // POST with a chat-shaped body so minimal local gateways that reject
  // empty-body model-list requests still answer; any response without a
  // model list (404/405/no data array) falls through to the chat call,
  // whose HTTP errors name the model. Fetch failures (DNS/TLS/timeout/
  // unreachable), 401/403/429/503 and HTTP 500 propagate as categorized
  // failures — a 500 model check must not silently fall through to a
  // second (chat) request on the same user action.
  private async assertModelOffered(model: string) {
    if (this.modelCheckDone) {
      if (this.modelCheckError) throw this.modelCheckError;
      return;
    }
    try {
      const res = await this.request("/models", { method: "POST", body: { messages: [{ role: "user", content: "model check" }] } });
      if (res.status === 429 || res.status === 503 || res.status === 401 || res.status === 403 || (res.status >= 500 && 600 > res.status)) {
        throw this.withFailure(this.statusFailure(res.status, res.retryAfter, `Model check for "${model}" at ${this.baseUrl}`));
      }
      if (Math.floor(res.status / 100) !== 2) { this.modelCheckDone = true; return; }
      if (!res.jsonOk) { this.modelCheckDone = true; return; }
      const data = asRecord(res.body)?.data;
      if (!Array.isArray(data)) { this.modelCheckDone = true; return; }
      const ids: string[] = [];
      for (const entry of data) {
        const rec = asRecord(entry);
        if (rec) {
          if (typeof rec.id === "string") ids.push(rec.id);
        }
      }
      if (!ids.includes(model)) {
        throw this.withFailure({ code: "PROVIDER_MODEL_NOT_OFFERED", message: `Model "${model}" is not offered by the endpoint at ${this.baseUrl} (offered models: ${ids.join(", ") || "none"}); the endpoint does not offer the configured model id (not listed). Set ${PROVIDER_MODEL_ENV} to an offered model.`, hint: `Set ${PROVIDER_MODEL_ENV} to a model id the endpoint offers, then probe again.` });
      }
      this.modelCheckDone = true;
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async proposeTurn(input: ProviderTurnInput): Promise<ProviderTurnResult> {
    const model = typeof this.model === "string" ? this.model.trim() : "";
    if (!model) {
      throw new Error(`No model configured: set ${PROVIDER_MODEL_ENV} for the OpenAI-compatible endpoint (model is empty or whitespace).`);
    }
    await this.assertModelOffered(model);
    const turnRes = await this.request("/chat/completions", {
      method: "POST",
      body: {
        model: model,
        messages: [
          { role: "system", content: `You propose Roblox Studio MCP tool calls. Available tools: ${input.availableTools.join(", ")}. Context:\n${input.contextText}${input.skillsText ? `\n\n${input.skillsText}` : ""}` },
          { role: "user", content: input.prompt },
        ],
        tools: input.availableTools.map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } })),
      },
    });
    const { status, body, retryAfter, contentType, jsonOk, snippet } = turnRes;
    if (Math.floor(status / 100) !== 2) {
      throw this.withFailure(this.statusFailure(status, retryAfter, `Chat completions for model "${model}"`));
    }
    if (!jsonOk) {
      throw this.withFailure({ code: "PROVIDER_BAD_RESPONSE", message: `OpenAI-compatible endpoint at ${this.baseUrl}/chat/completions returned HTTP ${status} with a non-JSON body (content-type: ${contentType ?? "unknown"}; body snippet: ${snippet}).`, hint: `Check ${PROVIDER_BASE_URL_ENV} points at an OpenAI-compatible endpoint (not a login/proxy page); the endpoint must answer /chat/completions with JSON.` });
    }
    const rec = asRecord(body);
    const badTurn = (shape: string) => this.withFailure({ code: "PROVIDER_BAD_RESPONSE", message: `OpenAI-compatible endpoint at ${this.baseUrl}/chat/completions returned an invalid-response/turn-empty turn (shape: ${shape}); no text or tool calls were invented from it.`, hint: `Check ${PROVIDER_BASE_URL_ENV} points at an OpenAI-compatible endpoint whose /chat/completions answers choices[0].message with string or text-part content; a misshapen or empty turn is never a clean empty success.` });
    if (!rec) throw badTurn("top-level body is not a JSON object");
    if (!Array.isArray(rec.choices) || rec.choices.length === 0) throw badTurn("choices is missing, not an array, or empty");
    const choice = asRecord(rec.choices[0]);
    const message = asRecord(choice?.message);
    if (!message) throw badTurn("choices[0].message is missing or not an object");
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
    let text = "";
    const content = message.content;
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (typeof part === "string") parts.push(part);
        else { const prec = asRecord(part); if (prec && typeof prec.text === "string") parts.push(prec.text); }
      }
      text = parts.join("");
      if (parts.length === 0 && content.length > 0) throw badTurn("message.content array has no text parts");
    } else if (content !== undefined && content !== null) {
      const crec = asRecord(content);
      if (crec && typeof crec.text === "string") text = crec.text;
      else throw badTurn(`message.content is ${typeof content} (expected string, text-part array, or text object)`);
    }
    const ctx: ToolCallParseCtx = { droppedNameless: 0, invalidCalls: 0, corrupt: [] };
    const toolCalls = parseToolCallsFromValue(message, ctx) ?? [];
    const diagnostics = parseDiagnostics(ctx);
    if (finishReason === "length" || finishReason === "content_filter") {
      diagnostics.push({ code: finishReason === "length" ? "PROVIDER_OUTPUT_TRUNCATED" : "PROVIDER_BAD_RESPONSE", severity: "error", message: `Endpoint turn ended with finish_reason "${finishReason}"; the returned text/tool calls are partial or filtered and must not be treated as a complete answer.`, hint: "Re-run the turn; a length/content_filter finish is named here instead of silently returning partial output as complete." });
    }
    const hasErrorDiag = diagnostics.some((d) => d.severity === "error");
    if (!text.trim() && toolCalls.length === 0 && !hasErrorDiag) {
      throw badTurn(`turn-empty: message content is empty and no tool calls were proposed (finish_reason: ${finishReason ?? "absent"})`);
    }
    if (finishReason === "length" || finishReason === "content_filter") return { text, toolCalls: [], diagnostics };
    return { text, toolCalls, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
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
    hint: "Install and sign in to Claude Code (set MADBLOX_PROVIDER_MODE=spawn-claude, install the `claude` CLI and sign in inside it), or install and sign in to Codex (set MADBLOX_PROVIDER_MODE=spawn-codex, install the `codex` CLI and sign in inside it), or set MADBLOX_PROVIDER_BASE_URL with MADBLOX_PROVIDER_MODE=openai (plus MADBLOX_PROVIDER_MODEL and MADBLOX_PROVIDER_API_KEY if your endpoint needs them) for a local/API endpoint. See companion/README.md. madblox is user-configured spawn/endpoint only; it holds no subscription credentials.",
  };
}

/** User-facing current-agent label for a provider id (AC-1). */
export function providerLabelFor(providerId: string): string {
  switch (providerId) {
    case "spawn-claude-code":
      return "Claude Code";
    case "spawn-codex":
      return "Codex";
    case "openai-compatible":
      return "OpenAI-compatible endpoint";
    case "fake":
      return "Fake provider (test double)";
    default:
      return providerId;
  }
}
