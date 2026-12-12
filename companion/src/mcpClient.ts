import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * Thin wrapper around the official MCP SDK's stdio client.
 *
 * The broker depends only on {@link McpClientLike}, so the transport can
 * be swapped (e.g. a hand-rolled JSON-RPC client) without touching broker
 * logic, diagnostics, or tests. The SDK was verified to install cleanly
 * (@modelcontextprotocol/sdk 1.32.x, CommonJS entry points work under
 * our CommonJS build); see companion/README.md decision log.
 */

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpClientLike {
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
  /** Bounded tail of the server's stderr, for diagnostics. */
  stderrTail(): string;
}

export interface McpConnectOptions {
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Handshake timeout in ms. Callers race-map failures to diagnostics. */
  timeoutMs: number;
}

export class McpConnectError extends Error {
  readonly stderrTailText: string;

  constructor(message: string, stderrTailText: string) {
    super(message);
    this.name = "McpConnectError";
    this.stderrTailText = stderrTailText;
  }
}

const STDERR_TAIL_LIMIT = 4000;

function filteredEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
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

export class SdkMcpClient implements McpClientLike {
  private readonly client: Client;
  private readonly transport: StdioClientTransport;
  private readonly requestTimeoutMs: number;
  private stderrText = "";

  private constructor(
    client: Client,
    transport: StdioClientTransport,
    requestTimeoutMs: number,
  ) {
    this.client = client;
    this.transport = transport;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  static async connect(options: McpConnectOptions): Promise<SdkMcpClient> {
    const instance = new SdkMcpClient(
      new Client(
        { name: "madblox-companion", version: "0.1.0" },
        { capabilities: {} },
      ),
      new StdioClientTransport({
        command: options.command,
        args: options.args ?? [],
        cwd: options.cwd,
        env: filteredEnv(options.env ?? process.env),
        // "pipe" (not a caller stream): the SDK surfaces it as
        // transport.stderr, a PassThrough safe to read for diagnostics.
        stderr: "pipe",
      }),
      options.timeoutMs,
    );
    instance.transport.stderr?.on("data", (chunk: Buffer) => {
      instance.stderrText = (instance.stderrText + chunk.toString("utf8")).slice(
        -STDERR_TAIL_LIMIT,
      );
    });

    try {
      await withTimeout(instance.client.connect(instance.transport), options.timeoutMs, "MCP handshake");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const tail = instance.stderrTail().trim();
      try {
        await instance.transport.close();
      } catch {
        // Already dead; nothing to clean up.
      }
      throw new McpConnectError(
        `Failed to connect to Studio MCP (${message})${tail ? `; stderr: ${tail.slice(-300)}` : ""}`,
        tail,
      );
    }
    return instance;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.client.listTools({}, { timeout: this.requestTimeoutMs });
    return result.tools.map((tool) => ({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.client.callTool(
      { name, arguments: args },
      undefined,
      { timeout: this.requestTimeoutMs },
    );
    return result as unknown;
  }

  async close(): Promise<void> {
    try {
      await this.client.close();
    } catch {
      // Peer may already be gone.
    }
    try {
      await this.transport.close();
    } catch {
      // Peer may already be gone.
    }
  }

  stderrTail(): string {
    return this.stderrText;
  }
}
