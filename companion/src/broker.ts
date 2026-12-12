import { accessSync, constants, existsSync } from "node:fs";
import {
  hostDiagnostics,
  probeHost,
  type Diagnostic,
} from "./diagnostics";
import { McpConnectError, SdkMcpClient, type McpClientLike, type McpToolInfo } from "./mcpClient";
import { parseStudioList, SessionRegistry, type StudioSession } from "./sessions";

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

const DEFAULT_TIMEOUT_MS = 5000;

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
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

  private stateValue: BrokerState = "stopped";
  private client: McpClientLike | null = null;
  private runtimeDiagnostics: Diagnostic[] = [];
  private sessionsChecked = false;
  private toolsCache: McpToolInfo[] | null = null;

  constructor(options: BrokerOptions = {}) {
    this.explicitCommand = options.command ?? null;
    this.args = options.args ?? [];
    this.env = options.env ?? process.env;
    this.cwd = options.cwd;
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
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
      if (existsSync(this.explicitCommand) && isExecutableFile(this.explicitCommand)) {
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
    const out: Diagnostic[] = [...this.hostSideDiagnostics(), ...this.runtimeDiagnostics];
    if (this.sessionsChecked) {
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
    this.runtimeDiagnostics = [];
    this.toolsCache = null;
    if (this.stateValue === "ready" && this.client) {
      return this.diagnostics();
    }
    this.stateValue = "starting";

    const command = this.helperPath();
    if (!command || !existsSync(command) || !isExecutableFile(command)) {
      this.stateValue = "failed";
      return this.diagnostics();
    }

    try {
      this.client = await SdkMcpClient.connect({
        command,
        args: this.args,
        env: this.env,
        cwd: this.cwd,
        timeoutMs: this.timeoutMs,
      });
      this.stateValue = "ready";
    } catch (error) {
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
    return this.diagnostics();
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.toolsCache = null;
    this.stateValue = "stopped";
    if (client) {
      try {
        await client.close();
      } catch {
        // Shutdown best-effort; the peer may already be gone.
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

  /** Tool listing passthrough. Cached after the first successful call. */
  async listTools(forceRefresh = false): Promise<McpToolInfo[]> {
    if (!forceRefresh && this.toolsCache) {
      return this.toolsCache;
    }
    const client = this.requireClient();
    try {
      const tools = await withTimeout(client.listTools(), this.timeoutMs, "tools/list");
      this.toolsCache = tools;
      return tools;
    } catch (error) {
      if (error instanceof BrokerNotReadyError) {
        throw error;
      }
      const diagnostic = this.failureDiagnostic(error, "tools/list");
      this.recordFailure(diagnostic);
      throw new BrokerNotReadyError(diagnostic);
    }
  }

  /**
   * Raw tools/call passthrough. Classification and approval gating
   * live in the HTTP layer and chatTurn; gate before calling this.
   * The only ungated internal caller is list_roblox_studios above.
   */
  async callTool(name: string, args: { [key: string]: unknown }) {
    const client = this.requireClient();
    try {
      return await withTimeout(client.callTool(name, args), this.timeoutMs, name);
    } catch (error) {
      if (error instanceof BrokerNotReadyError) {
        throw error;
      }
      const diagnostic = this.failureDiagnostic(error, name);
      this.recordFailure(diagnostic);
      throw new BrokerNotReadyError(diagnostic);
    }
  }

  /**
   * Refresh the session registry via the read-only `list_roblox_studios`
   * tool. Throws {@link BrokerNotReadyError} (with a diagnostic) on
   * failure; the previous registry contents are kept.
   */
  async refreshSessions(): Promise<StudioSession[]> {
    const client = this.requireClient();
    let result: unknown;
    try {
      result = await withTimeout(
        client.callTool("list_roblox_studios", {}),
        this.timeoutMs,
        "list_roblox_studios",
      );
    } catch (error) {
      const diagnostic = this.failureDiagnostic(error, "list_roblox_studios");
      this.recordFailure(diagnostic);
      throw new BrokerNotReadyError(diagnostic);
    }
    const sessions = parseStudioList(result);
    this.registry.replaceAll(sessions);
    this.sessionsChecked = true;
    return this.registry.list();
  }

  /** Picker selection only; false for an unknown studio_id. */
  selectSession(studioId: string): boolean {
    return this.registry.select(studioId);
  }
}
