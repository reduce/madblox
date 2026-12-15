import { accessSync, constants, statSync } from "node:fs";
import {
  errnoCode,
  hostDiagnostics,
  probeHost,
  type Diagnostic,
} from "./diagnostics";
import { McpConnectError, SdkMcpClient, type McpClientLike, type McpToolInfo } from "./mcpClient";
import { parseStudioListDetailed, SessionRegistry, type StudioSession } from "./sessions";

/**
 * StudioMcpBroker: spawns the official Studio MCP helper over stdio,
 * keeps a session registry (studio_id picker data), and exposes tool
 * listing passthrough. Transport to MCP clients lives in httpServer.ts.
 *
 * The HTTP layer exposes a gated tools/call endpoint (issue #3):
 * every call is classified (toolClassification.ts) and gated
 * (approvals.ts) before broker.ts forwards it. Internally,
 * session refresh still invokes only `list_roblox_studios`.
 *
 * Failure contract: `start()` never throws and never hangs. Missing
 * Studio/helper, a helper that exits immediately, and handshake or
 * listing timeouts all land as actionable {@link Diagnostic}s.
 */

export type BrokerState = "stopped" | "starting" | "ready" | "failed";

export interface BrokerOptions {
  /** Explicit helper command (tests / MADBLOX_STUDIO_MCP_CMD). */
  command?: string;
  args?: string[];
  /** Environment for probing and for the child process. */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Per-request timeout in ms (handshake, tools/list, tools/call). */
  requestTimeoutMs?: number;
}

export class BrokerNotReadyError extends Error {
  readonly diagnostic: Diagnostic;

  constructor(diagnostic: Diagnostic) {
    super(`${diagnostic.code}: ${diagnostic.message}`);
    this.name = "BrokerNotReadyError";
    this.diagnostic = diagnostic;
  }
}

export const DEFAULT_TIMEOUT_MS = 5000;
/** Largest delay Node's setTimeout accepts before clamping to 1ms (2^31-1). */
export const MAX_TIMEOUT_MS = 2147483647;
export const BROKER_TIMEOUT_ENV = "MADBLOX_BROKER_TIMEOUT_MS";
/**
 * Burst-coalescing window for single-flight joins (AC-19/F4): calls arriving
 * within this window of an in-flight fetch join it (one round-trip per burst);
 * a forced call arriving later is a new-generation intent and fetches fresh
 * (generation guard then protects the cache from the older fetch).
 */
export const SINGLE_FLIGHT_COALESCE_MS = 100;
/** Bounded grace after a non-transport RPC failure for a following transport close to land (F1). */
export const RPC_ERROR_GRACE_MS = 300;

/**
 * Validate MADBLOX_BROKER_TIMEOUT_MS once for every entry point (CLI + GUI).
 * Unset/blank -> no override (broker default). Set-but-invalid (non-numeric,
 * <= 0, non-finite, or > {@link MAX_TIMEOUT_MS} — Node would clamp such a
 * setTimeout to 1ms, a fake instant timeout) -> no override plus a
 * diagnostic naming the raw value, so the fallback to
 * {@link DEFAULT_TIMEOUT_MS} is loud, never silent.
 */
export function parseBrokerTimeoutMs(raw: string | undefined): {
  timeoutMs: number | undefined;
  diagnostic: Diagnostic | null;
} {
  if (raw === undefined || raw.trim().length === 0) {
    return { timeoutMs: undefined, diagnostic: null };
  }
  if (!/^\d+$/.test(raw)) {
    return {
      timeoutMs: undefined,
      diagnostic: {
        code: "BROKER_TIMEOUT_INVALID",
        severity: "warn",
        message: `${BROKER_TIMEOUT_ENV} "${raw}" is not a valid timeout (expected a positive finite integer number of milliseconds up to ${MAX_TIMEOUT_MS}); falling back to ${DEFAULT_TIMEOUT_MS}ms.`,
        hint: `Unset ${BROKER_TIMEOUT_ENV} for the default ${DEFAULT_TIMEOUT_MS}ms, or set it to a positive integer number of milliseconds at most ${MAX_TIMEOUT_MS} (for example 15000 for a slow helper), then restart/refresh.`,
      },
    };
  }
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0 && value > MAX_TIMEOUT_MS ? false : Number.isInteger(value) && value > 0) {
    return { timeoutMs: value, diagnostic: null };
  }
  return {
    timeoutMs: undefined,
    diagnostic: {
      code: "BROKER_TIMEOUT_INVALID",
      severity: "warn",
      message: `${BROKER_TIMEOUT_ENV} "${raw}" is not a valid timeout (expected a positive finite number of milliseconds up to ${MAX_TIMEOUT_MS}); falling back to ${DEFAULT_TIMEOUT_MS}ms.`,
      hint: `Unset ${BROKER_TIMEOUT_ENV} for the default ${DEFAULT_TIMEOUT_MS}ms, or set it to a positive number of milliseconds at most ${MAX_TIMEOUT_MS} (for example 15000 for a slow helper), then restart/refresh.`,
    },
  };
}
interface FileIdentitySnapshot {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

interface ExecutableProbe {
  executable: boolean;
  /** Non-ENOENT errno when the path could not be probed (EACCES, ELOOP, ...). */
  errorCode?: string;
  /** Errno from a failed X_OK access on a successfully statted file (e.g. EACCES). */
  accessErrorCode?: string;
  /** True when the file identity changed between stat and the post-access re-stat. */
  changedDuringProbe?: boolean;
  /** Identity of the probed file; start() re-stats against this before spawn (F8). */
  snapshot?: FileIdentitySnapshot;
}

function identityOf(stats: { dev: number; ino: number; size: number; mtimeMs: number }): FileIdentitySnapshot {
  return { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
}

function fileIdentityMatches(path: string, snapshot: FileIdentitySnapshot): boolean {
  try {
    const stats = statSync(path);
    return (
      stats.isFile() &&
      stats.dev === snapshot.dev &&
      stats.ino === snapshot.ino &&
      stats.size === snapshot.size &&
      stats.mtimeMs === snapshot.mtimeMs
    );
  } catch {
    return false;
  }
}

function helperChangedDiagnostic(path: string): Diagnostic {
  return {
    code: "HELPER_CHANGED_DURING_PROBE",
    severity: "error",
    message: `Studio MCP helper at ${path} changed while it was being probed/started (file identity differs from the probed snapshot); refusing to execute an unverified file.`,
    hint: "The helper likely changed under us (e.g. a Studio update replacing it); refresh to re-probe the current file before spawning.",
    path,
  };
}

function probeExecutableFile(path: string): ExecutableProbe {
  let before;
  try {
    before = statSync(path);
    if (!before.isFile()) {
      return { executable: false };
    }
  } catch (error) {
    const code = errnoCode(error);
    if (code && code !== "ENOENT") return { executable: false, errorCode: code };
    return { executable: false };
  }
  let accessErrorCode: string | undefined;
  try {
    accessSync(path, constants.X_OK);
  } catch (error) {
    accessErrorCode = errnoCode(error);
  }
  // Narrow (not eliminate) the stat/access race: re-stat and compare file
  // identity. A residual race remains between this re-stat and spawn.
  try {
    const after = statSync(path);
    if (
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs ||
      after.size !== before.size
    ) {
      return { executable: false, changedDuringProbe: true, ...(accessErrorCode ? { accessErrorCode } : {}) };
    }
  } catch {
    return { executable: false, changedDuringProbe: true, ...(accessErrorCode ? { accessErrorCode } : {}) };
  }
  if (accessErrorCode) {
    return { executable: false, accessErrorCode };
  }
  return { executable: true, snapshot: identityOf(before) };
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class StudioMcpBroker {
  readonly registry = new SessionRegistry();

  private readonly explicitCommand: string | null;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd?: string;
  private readonly timeoutMs: number;
  /** Loud fallback notice when requestTimeoutMs exceeded the setTimeout bound (or was non-finite). */
  readonly timeoutDiagnostic: Diagnostic | null;

  private stateValue: BrokerState = "stopped";
  private client: McpClientLike | null = null;
  private runtimeDiagnostics: Diagnostic[] = [];
  private sessionsChecked = false;
  private sessionListParseFailed = false;
  private toolsCache: McpToolInfo[] | null = null;
  private startInFlight: Promise<Diagnostic[]> | null = null;
  private lifecycleGeneration = 0;
  private toolsCacheGeneration = 0;
  private toolsFetchSeq = 0;
  private toolsInFlight: { promise: Promise<McpToolInfo[]>; startedAt: number; seq: number } | null = null;
  private sessionsInFlight: { promise: Promise<StudioSession[]>; startedAt: number } | null = null;
  private refreshAllInFlight: { promise: Promise<{ sessions: StudioSession[]; tools: McpToolInfo[] }>; startedAt: number } | null = null;

  constructor(options: BrokerOptions = {}) {
    this.explicitCommand = options.command ?? null;
    this.args = options.args ?? [];
    this.env = options.env ?? process.env;
    this.cwd = options.cwd;
    const requested = options.requestTimeoutMs;
    if (
      requested !== undefined &&
      (!Number.isInteger(requested) || !Number.isFinite(requested) || requested > MAX_TIMEOUT_MS || !(requested > 0))
    ) {
      this.timeoutMs = DEFAULT_TIMEOUT_MS;
      this.timeoutDiagnostic = {
        code: "BROKER_TIMEOUT_INVALID",
        severity: "warn",
        message: `Broker requestTimeoutMs ${String(requested)} is not a valid timeout (expected a positive finite number of milliseconds up to ${MAX_TIMEOUT_MS}); falling back to ${DEFAULT_TIMEOUT_MS}ms.`,
        hint: `Omit requestTimeoutMs for the default ${DEFAULT_TIMEOUT_MS}ms, or pass a positive finite number of milliseconds at most ${MAX_TIMEOUT_MS}.`,
      };
    } else {
      this.timeoutMs =
        requested !== undefined && Number.isFinite(requested) && requested > 0
          ? requested
          : DEFAULT_TIMEOUT_MS;
      this.timeoutDiagnostic = null;
    }
  }

  get state(): BrokerState {
    return this.stateValue;
  }

  /** Helper command in effect: explicit override, else the probed path. */
  helperPath(): string | null {
    if (this.explicitCommand) {
      return this.explicitCommand;
    }
    return probeHost(this.env).helperPath;
  }

  private hostSideDiagnostics(): Diagnostic[] {
    if (this.explicitCommand) {
      const probed = probeExecutableFile(this.explicitCommand);
      if (probed.executable) {
        return [
          {
            code: "OK",
            severity: "ok",
            message: `Configured Studio MCP command found: ${this.explicitCommand}.`,
            hint: "The broker will spawn this command over stdio.",
            path: this.explicitCommand,
          },
        ];
      }
      if (probed.errorCode) {
        return [
          {
            code: "HELPER_INACCESSIBLE",
            severity: "error",
            message: `Configured Studio MCP command at ${this.explicitCommand} exists but could not be accessed (${probed.errorCode}). This is a permissions/path problem, not a missing helper.`,
            hint: `Check read/execute permission on every directory leading to ${this.explicitCommand}, replace a symlink loop at that path, and on macOS confirm the folder is not TCC-protected; then refresh. Errno: ${probed.errorCode}.`,
            path: this.explicitCommand,
          },
        ];
      }
      if (probed.changedDuringProbe) {
        return [
          {
            code: "HELPER_CHANGED_DURING_PROBE",
            severity: "error",
            message: `Configured Studio MCP command at ${this.explicitCommand} changed while it was being probed (file replaced during stat/access).`,
            hint: "The helper likely changed under us (e.g. a Studio update replacing it); refresh to re-probe the current file before spawning.",
            path: this.explicitCommand,
          },
        ];
      }
      if (probed.accessErrorCode) {
        return [
          {
            code: "HELPER_MISSING",
            severity: "error",
            message: `Configured Studio MCP command exists but is not executable (${probed.accessErrorCode}): ${this.explicitCommand}. The access errno ${probed.accessErrorCode} distinguishes a permission problem from a missing file.`,
            hint: `Restore execute permission on ${this.explicitCommand} (e.g. chmod +x) or point the command at an executable helper, then refresh. Errno: ${probed.accessErrorCode}.`,
            path: this.explicitCommand,
          },
        ];
      }
      return [
        {
          code: "HELPER_MISSING",
          severity: "error",
          message: `Configured Studio MCP command does not exist or is not executable: ${this.explicitCommand}.`,
          hint: "Point MADBLOX_STUDIO_MCP_PATH / the configured command at the official helper (macOS: /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP), or install/update Roblox Studio, then refresh.",
          path: this.explicitCommand,
        },
      ];
    }
    return hostDiagnostics(probeHost(this.env));
  }

  diagnostics(): Diagnostic[] {
    const out: Diagnostic[] = [
      ...(this.timeoutDiagnostic ? [this.timeoutDiagnostic] : []),
      ...this.hostSideDiagnostics(),
      ...this.runtimeDiagnostics,
    ];
    if (this.sessionsChecked && !this.sessionListParseFailed) {
      out.push(...this.registry.diagnostics());
    }
    if (this.stateValue === "stopped") {
      out.push({
        code: "BROKER_NOT_READY",
        severity: "warn",
        message: "Studio MCP broker is not started.",
        hint: "Start the companion broker, fix any errors above, then refresh sessions.",
      });
    } else if (this.stateValue === "starting") {
      out.push({
        code: "BROKER_NOT_READY",
        severity: "warn",
        message: "Studio MCP broker is starting.",
        hint: "Wait for the handshake to finish, then refresh.",
      });
    }
    return out;
  }

  status(): {
    state: BrokerState;
    helperPath: string | null;
    sessions: StudioSession[];
    selectedStudioId: string | null;
    diagnostics: Diagnostic[];
  } {
    return {
      state: this.stateValue,
      helperPath: this.helperPath(),
      sessions: this.registry.list(),
      selectedStudioId: this.registry.selectedId(),
      diagnostics: this.diagnostics(),
    };
  }

  /**
   * Spawn the helper and complete the MCP handshake. Never throws:
   * every failure becomes a diagnostic visible via {@link diagnostics}.
   */
   async start(): Promise<Diagnostic[]> {
     if (this.startInFlight) {
       return this.startInFlight;
     }
     if (this.stateValue === "ready" && this.client) {
       this.runtimeDiagnostics = [];
       this.invalidateToolsCache();
       this.sessionListParseFailed = false;
       return this.diagnostics();
     }
     const generation = this.lifecycleGeneration;
     const pending = this.doStart(generation);
     this.startInFlight = pending;
     try {
       return await pending;
     } finally {
       if (this.startInFlight === pending) {
         this.startInFlight = null;
       }
     }
   }
 
   private async doStart(generation: number): Promise<Diagnostic[]> {
     this.runtimeDiagnostics = [];
     this.invalidateToolsCache();
     this.toolsInFlight = null;
     this.sessionsInFlight = null;
     this.refreshAllInFlight = null;
     this.sessionListParseFailed = false;
     if (generation === this.lifecycleGeneration) {
       this.stateValue = "starting";
     }
     const command = this.helperPath();
     const commandProbe = command ? probeExecutableFile(command) : { executable: false };
     if (!command || !commandProbe.executable) {
       if (generation === this.lifecycleGeneration) {
         this.stateValue = "failed";
       }
       return this.diagnostics();
     }
     // F8: re-stat identity immediately before spawn against the probe snapshot.
     if (!commandProbe.snapshot || !fileIdentityMatches(command, commandProbe.snapshot)) {
       if (generation === this.lifecycleGeneration) {
         this.stateValue = "failed";
         this.runtimeDiagnostics = [helperChangedDiagnostic(command)];
       }
       return this.diagnostics();
     }
     try {
       let connected: SdkMcpClient | null = null;
       const client = await SdkMcpClient.connect({
         command,
         args: this.args,
         env: this.env,
         cwd: this.cwd,
         timeoutMs: this.timeoutMs,
         onClose: () => {
           if (connected) this.markTransportClosed(connected);
         },
       });
       connected = client;
       if (generation !== this.lifecycleGeneration) {
         // stop() during starting wins: reap the just-connected helper.
         try {
           await withTimeout(client.close(), this.timeoutMs, "broker stop");
         } catch {
           // Best-effort reap; the peer may already be gone.
         }
         if (this.client === client) {
           this.client = null;
         }
         return this.diagnostics();
       }
       // F8: file changed during the handshake window; fail closed.
       if (!commandProbe.snapshot || !fileIdentityMatches(command, commandProbe.snapshot)) {
         try {
           await withTimeout(client.close(), this.timeoutMs, "broker stop");
         } catch {
           // Best-effort close before failing closed.
         }
         this.stateValue = "failed";
         this.runtimeDiagnostics = [helperChangedDiagnostic(command)];
         return this.diagnostics();
       }
       this.client = client;
       this.stateValue = "ready";
     } catch (error) {
       if (generation === this.lifecycleGeneration) {
         this.client = null;
         this.stateValue = "failed";
         const detail =
           error instanceof McpConnectError
             ? error.message
             : `Could not start Studio MCP helper (${errorMessage(error)}).`;
         this.runtimeDiagnostics = [
           {
             code: "HELPER_NOT_RESPONDING",
             severity: "error",
             message: `Studio MCP helper at ${command} did not complete the MCP handshake. ${detail}`,
             hint: "Update Roblox Studio to the latest version, confirm Studio is running with a place open and MCP enabled (Assistant > Manage MCP Servers), then refresh. If this persists after an update, the helper may be stale or moved - re-check the official path at https://create.roblox.com/docs/studio/mcp",
             path: command,
           },
         ];
       }
     }
     return this.diagnostics();
   }
 
   async stop(): Promise<void> {
     // Generation bump: an in-flight start completion must not flip back to ready.
     this.lifecycleGeneration += 1;
     this.startInFlight = null;
     const client = this.client;
     this.client = null;
     this.invalidateToolsCache();
     this.toolsInFlight = null;
     this.sessionsInFlight = null;
     this.refreshAllInFlight = null;
     this.stateValue = "stopped";
     if (client) {
       try {
         // Bounded close (DS-2): a wedged helper must not hang shutdown.
         await withTimeout(client.close(), this.timeoutMs, "broker stop");
       } catch {
         // Shutdown best-effort; the peer may already be gone (or wedged).
       }
     }
   }

  private requireClient(): McpClientLike {
    if (this.stateValue !== "ready" || !this.client) {
      const diagnostic: Diagnostic =
        this.runtimeDiagnostics.find((d) => d.severity === "error") ??
        this.hostSideDiagnostics().find((d) => d.severity === "error") ?? {
          code: "BROKER_NOT_READY",
          severity: "warn",
          message: "Studio MCP broker is not ready.",
          hint: "Start the broker (or launch the companion app), fix any diagnostics, then retry.",
        };
      throw new BrokerNotReadyError(diagnostic);
    }
    return this.client;
  }

  private failureDiagnostic(error: unknown, action: string): Diagnostic {
    const message = errorMessage(error);
    const timedOut = /timed out/i.test(message);
    return {
      code: timedOut ? "HELPER_NOT_RESPONDING" : "HELPER_STALE_OR_INCOMPATIBLE",
      severity: "error",
      message: timedOut
        ? `Studio MCP helper did not respond during ${action}: ${message}`
        : `Studio MCP helper could not complete ${action} (it may be stale or incompatible with this broker): ${message}`,
      hint: "Update Roblox Studio to the latest version, restart Studio with a place open, confirm MCP is enabled (Assistant > Manage MCP Servers), then refresh. Helper location: https://create.roblox.com/docs/studio/mcp",
      ...(this.helperPath() ? { path: this.helperPath() as string } : {}),
    };
  }

  private recordFailure(diagnostic: Diagnostic): void {
    this.runtimeDiagnostics = [
      ...this.runtimeDiagnostics.filter((d) => d.code !== diagnostic.code),
      diagnostic,
    ];
  }

  /** Transport-death errors (helper exited) vs timeouts/RPC errors: only the former kill `ready`. */
  private isTransportDeath(message: string): boolean {
    return /connection closed|transport closed|transport error|disconnect|not connected|EPIPE|ECONNRESET|broken pipe|channel closed|client closed/i.test(
      message,
    );
  }

   private invalidateToolsCache(): void {
     this.toolsCache = null;
     this.toolsCacheGeneration += 1;
   }
 
   private markTransportClosed(client: McpClientLike): void {
     if (this.client !== client || this.stateValue !== "ready") return;
     this.client = null;
     this.invalidateToolsCache();
     this.stateValue = "failed";
     this.recordFailure({
       code: "HELPER_NOT_RESPONDING",
       severity: "error",
       message:
         "Studio MCP helper connection closed (the helper exited or its transport died) while the broker was idle; cached tools were discarded and the broker is no longer ready.",
       hint: "Restart Roblox Studio with a place open and MCP enabled (Assistant > Manage MCP Servers), then refresh to reconnect the helper.",
       ...(this.helperPath() ? { path: this.helperPath() as string } : {}),
     });
   }
 
   private async handleRequestFailure(error: unknown, action: string, client: McpClientLike): Promise<Diagnostic> {
     let message = errorMessage(error);
     const tail = client.stderrTail().trim();
     if (tail && !message.includes(tail.slice(-300))) {
       message = `${message}; stderr: ${tail.slice(-300)}`;
     }
     const diagnostic = this.failureDiagnostic(new Error(message), action);
     this.recordFailure(diagnostic);
     if (this.isTransportDeath(message)) {
       // Helper died mid-request: leave `ready`, drop the client + stale
       // cache so tools are never served as live from cache afterwards.
       // Timeouts and RPC errors keep the client (recovery stays possible).
       if (this.client === client) {
         this.client = null;
         this.invalidateToolsCache();
         this.stateValue = "failed";
       }
       return diagnostic;
     }
     // F1: an RPC error/timeout may be immediately followed by helper exit
     // (error-then-die). A bounded grace lets the transport-close handler
     // land so state/cache are coherent when the caller observes the
     // failure; a live helper is unaffected beyond the delay and same-
     // client recovery remains possible (BSEA-3).
     await new Promise<void>((resolve) => setTimeout(resolve, RPC_ERROR_GRACE_MS));
     return diagnostic;
   }

  /** Effective per-leg timeout: caller budget (remaining outer ms), capped at the per-request timeout. */
  private legTimeoutMs(budgetMs?: number): number {
    if (budgetMs === undefined) return this.timeoutMs;
    return Math.min(budgetMs, this.timeoutMs);
  }

  /** Tool listing passthrough. Cached after the first successful non-empty call; single-flighted per burst (AC-19) with generation-guarded cache writes (AC-31). */
  async listTools(forceRefresh = false, budgetMs?: number, joinIfStartedAfter?: number): Promise<McpToolInfo[]> {
    if (!forceRefresh && this.toolsCache && this.toolsCache.length > 0) {
      return this.toolsCache;
    }
    const inflight = this.toolsInFlight;
    if (inflight) {
      const age = Date.now() - inflight.startedAt;
      if (!forceRefresh || age <= SINGLE_FLIGHT_COALESCE_MS || (joinIfStartedAfter !== undefined && inflight.startedAt >= joinIfStartedAfter)) {
        return inflight.promise;
      }
    }
    const client = this.requireClient();
    const seq = ++this.toolsFetchSeq;
    const promise = this.fetchTools(client, seq, budgetMs);
    const record = { promise, startedAt: Date.now(), seq };
    this.toolsInFlight = record;
    try {
      return await promise;
    } finally {
      if (this.toolsInFlight === record) {
        this.toolsInFlight = null;
      }
    }
  }

  private async fetchTools(client: McpClientLike, seq: number, budgetMs?: number): Promise<McpToolInfo[]> {
    try {
      const rawTools = await withTimeout(client.listTools(), this.legTimeoutMs(budgetMs), "tools/list");
      // TEET-2: dedupe by tool name, first wins (same rule as sessions/renderer).
      const seenNames = new Set<string>();
      const tools = rawTools.filter((tool) => {
        if (seenNames.has(tool.name)) return false;
        seenNames.add(tool.name);
        return true;
      });
      // Generation guard: only the latest fetch on the current client may
      // write the cache, so a slow stale fetch cannot overwrite a newer one.
      if (seq === this.toolsFetchSeq && this.client === client) {
        if (tools.length > 0) {
          this.toolsCache = tools;
          this.toolsCacheGeneration += 1;
        } else {
          // AC-31(b): an empty success is never cached as live.
          this.invalidateToolsCache();
        }
      }
      return tools;
    } catch (error) {
      if (error instanceof BrokerNotReadyError) {
        throw error;
      }
      const diagnostic = await this.handleRequestFailure(error, "tools/list", client);
      // AC-31(a): a failed forced refresh invalidates live cache serving.
      if (seq === this.toolsFetchSeq) {
        this.invalidateToolsCache();
      }
      throw new BrokerNotReadyError(diagnostic);
    }
  }

  /**
   * Raw tools/call passthrough. Classification and approval gating
   * live in the HTTP layer and chatTurn; gate before calling this.
   * The only ungated internal caller is list_roblox_studios above.
   */
  async callTool(name: string, args: { [key: string]: unknown }) {
    const trimmedName = typeof name === "string" ? name.trim() : name;
    const client = this.requireClient();
    try {
      return await withTimeout(client.callTool(trimmedName, args), this.timeoutMs, trimmedName);
    } catch (error) {
      if (error instanceof BrokerNotReadyError) {
        throw error;
      }
      const diagnostic = await this.handleRequestFailure(error, trimmedName, client);
      throw new BrokerNotReadyError(diagnostic);
    }
  }

  /**
   * Refresh the session registry via the read-only `list_roblox_studios`
   * tool. Throws {@link BrokerNotReadyError} (with a diagnostic) on
   * failure; the previous registry contents are kept.
   */
  async refreshSessions(budgetMs?: number): Promise<StudioSession[]> {
    const inflight = this.sessionsInFlight;
    if (inflight && Date.now() - inflight.startedAt <= SINGLE_FLIGHT_COALESCE_MS) {
      return inflight.promise;
    }
    const promise = this.refreshSessionsOnce(budgetMs);
    const record = { promise, startedAt: Date.now() };
    this.sessionsInFlight = record;
    try {
      return await promise;
    } finally {
      if (this.sessionsInFlight === record) {
        this.sessionsInFlight = null;
      }
    }
  }

  private async refreshSessionsOnce(budgetMs?: number): Promise<StudioSession[]> {
    const client = this.requireClient();
    let result: unknown;
    try {
      result = await withTimeout(
        client.callTool("list_roblox_studios", {}),
        this.legTimeoutMs(budgetMs),
        "list_roblox_studios",
      );
    } catch (error) {
      const diagnostic = await this.handleRequestFailure(error, "list_roblox_studios", client);
      throw new BrokerNotReadyError(diagnostic);
    }
    const parsed = parseStudioListDetailed(result);
    if (parsed.parseError) {
      // Corrupt/shape-drifted payload is not "no sessions": keep the known
      // registry + selection and surface a distinct coded diagnostic.
      this.sessionListParseFailed = true;
      this.sessionsChecked = true;
      const diagnostic: Diagnostic = {
        code: "SESSION_LIST_PARSE_FAILED",
        severity: "error",
        message: `Could not read the Studio session list from the helper: ${parsed.parseError} Previous sessions were kept unchanged.`,
        hint: "Restart Studio with a place open (the helper may have been restarted mid-reply), update Roblox Studio if this persists, then refresh. If a place is open, it is not a 'no sessions' problem.",
      };
      this.runtimeDiagnostics = this.runtimeDiagnostics.filter((d) => d.code !== "SESSION_LIST_ENTRIES_DROPPED");
      this.recordFailure(diagnostic);
      throw new BrokerNotReadyError(diagnostic);
    }
    this.sessionListParseFailed = false;
    this.registry.replaceAll(parsed.sessions);
    this.sessionsChecked = true;
    this.runtimeDiagnostics = this.runtimeDiagnostics.filter((d) => d.code !== "SESSION_LIST_PARSE_FAILED");
    if (parsed.droppedCount > 0) {
      // TEET-1 partial drop: valid sessions survive; warn loudly, do not throw.
      this.recordFailure({
        code: "SESSION_LIST_ENTRIES_DROPPED",
        severity: "warn",
        message: `Session list from the helper dropped ${parsed.droppedCount} candidate(s) without a usable studio_id (kept ${parsed.sessions.length} of ${parsed.candidateCount} candidate(s)); showing the usable sessions, but the list may be incomplete and the helper payload shape may have drifted.`,
        hint: "Refresh again; if entries keep dropping, restart Studio with a place open and update Roblox Studio if this persists.",
      });
    } else {
      this.runtimeDiagnostics = this.runtimeDiagnostics.filter((d) => d.code !== "SESSION_LIST_ENTRIES_DROPPED");
    }
    return this.registry.list();
  }

  /**
   * Composed refresh (sessions, then tools) under ONE outer deadline
   * (DS-3): total elapsed is bounded by this broker's per-request
   * timeout, not the sum of the legs. The remaining budget is passed
   * into the second leg. Throws the first leg's coded
   * {@link BrokerNotReadyError} unchanged.
   */
  async refreshAll(): Promise<{ sessions: StudioSession[]; tools: McpToolInfo[] }> {
    const inflight = this.refreshAllInFlight;
    if (inflight && Date.now() - inflight.startedAt <= SINGLE_FLIGHT_COALESCE_MS) {
      return inflight.promise;
    }
    const promise = this.refreshAllOnce();
    const record = { promise, startedAt: Date.now() };
    this.refreshAllInFlight = record;
    try {
      return await promise;
    } finally {
      if (this.refreshAllInFlight === record) {
        this.refreshAllInFlight = null;
      }
    }
  }

  private async refreshAllOnce(): Promise<{ sessions: StudioSession[]; tools: McpToolInfo[] }> {
    const startedAt = Date.now();
    const toolsGenerationAtStart = this.toolsCacheGeneration;
    const deadline = Date.now() + this.timeoutMs;
    const remaining = () => deadline - Date.now();
    if (remaining() <= 0) {
      const diagnostic = this.failureDiagnostic(
        new Error(`refresh timed out after ${this.timeoutMs}ms`),
        "refresh",
      );
      this.recordFailure(diagnostic);
      throw new BrokerNotReadyError(diagnostic);
    }
    const sessions = await this.refreshSessions(remaining());
    if (remaining() <= 0) {
      const diagnostic = this.failureDiagnostic(
        new Error(`refresh timed out after ${this.timeoutMs}ms`),
        "refresh",
      );
      this.recordFailure(diagnostic);
      throw new BrokerNotReadyError(diagnostic);
    }
    // Tools leg: reuse a cache populated during the sessions leg instead
    // of a second round-trip (concurrent GET /tools?refresh=1 + POST /refresh).
    if (this.toolsCacheGeneration !== toolsGenerationAtStart && this.toolsCache && this.toolsCache.length > 0) {
      return { sessions, tools: this.toolsCache };
    }
    const tools = await this.listTools(true, remaining(), startedAt - SINGLE_FLIGHT_COALESCE_MS);
    return { sessions, tools };
  }

  /** Picker selection only; false for an unknown studio_id. Ids are trimmed at this boundary (BC-3/F10). */
  selectSession(studioId: string): boolean {
    return this.registry.select(typeof studioId === "string" ? studioId.trim() : studioId);
  }
}
