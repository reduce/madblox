import { StringDecoder } from "node:string_decoder";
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
  callTool(name: string, args: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>;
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
  /** Invoked when the transport closes (helper exited). Protocol chains it. */
  onClose?: () => void;
}

export class McpConnectError extends Error {
  readonly stderrTailText: string;
  /** Captured transport/protocol error text during handshake, when any. */
  readonly protocolErrorText: string | null;

  constructor(message: string, stderrTailText: string, protocolErrorText: string | null = null) {
    super(message);
    this.name = "McpConnectError";
    this.stderrTailText = stderrTailText;
    this.protocolErrorText = protocolErrorText;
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
  private readonly stderrDecoder = new StringDecoder("utf8");
  private transportErrorText: string | null = null;

  private constructor(
    client: Client,
    transport: StdioClientTransport,
    requestTimeoutMs: number,
  ) {
    this.client = client;
    this.transport = transport;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  private diagnosticDetail(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    const tail = this.stderrTail().trim();
    const protocol = this.transportErrorText;
    let detail = message;
    if (protocol && !detail.includes(protocol.slice(0, 200))) {
      detail = `${detail}; transport/protocol error: ${protocol.slice(0, 300)}`;
    }
    if (tail && !detail.includes(tail.slice(-300))) {
      detail = `${detail}; stderr: ${tail.slice(-300)}`;
    }
    return detail;
  }

  private wrapFailure(error: unknown): Error {
    const detail = this.diagnosticDetail(error);
    const original = error instanceof Error ? error.message : String(error);
    return detail === original
      ? (error instanceof Error ? error : new Error(detail))
      : new Error(detail, { cause: error });
  }

  static async connect(options: McpConnectOptions): Promise<SdkMcpClient> {
    const timeoutMs =
      Number.isInteger(options.timeoutMs) && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 && !(options.timeoutMs > 2147483647)
        ? options.timeoutMs
        : 5000;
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
      timeoutMs,
    );
    instance.transport.stderr?.on("data", (chunk: Buffer) => {
      instance.stderrText = (instance.stderrText + instance.stderrDecoder.write(chunk)).slice(
        -STDERR_TAIL_LIMIT,
      );
    });
    // Set BEFORE client.connect: the SDK Protocol chains prior handlers,
    // so these observers see transport close/errors without replacing
    // the SDK's own handling.
    instance.transport.onclose = () => {
      options.onClose?.();
    };
    instance.transport.onerror = (error: Error) => {
      instance.transportErrorText = error instanceof Error ? error.message : String(error);
    };

    try {
      await withTimeout(instance.client.connect(instance.transport), timeoutMs, "MCP handshake");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const tail = instance.stderrTail().trim();
      const protocol = instance.transportErrorText;
      try {
        await instance.transport.close();
      } catch {
        // Already dead; nothing to clean up.
      }
      const isTimeout = /timed out/i.test(message);
      const classified =
        protocol && isTimeout
          ? `protocol/transport error during handshake: ${protocol.slice(0, 300)} (handshake also timed out: ${message})`
          : protocol && !message.includes(protocol.slice(0, 200))
            ? `${message}; transport/protocol error: ${protocol.slice(0, 300)}`
            : message;
      throw new McpConnectError(
        `Failed to connect to Studio MCP (${classified})${tail ? `; stderr: ${tail.slice(-300)}` : ""}`,
        tail,
        protocol,
      );
    }
    return instance;
  }

  async listTools(): Promise<McpToolInfo[]> {
    // F2: clear sticky transport error at operation start so a later
    // failure diagnostic only reflects this operation.
    this.transportErrorText = null;
    try {
      const result = await this.client.listTools({}, { timeout: this.requestTimeoutMs });
      this.transportErrorText = null;
      return result.tools.map((tool) => ({
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      }));
    } catch (error) {
      throw this.wrapFailure(error);
    }
  }

  async callTool(name: string, args: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown> {
    // F2: clear sticky transport error at operation start.
    this.transportErrorText = null;
    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isInteger(options.timeoutMs) && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 && !(options.timeoutMs > 2147483647)
        ? options.timeoutMs
        : this.requestTimeoutMs;
    try {
      const result = await this.client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: timeoutMs },
      );
      return result as unknown;
    } catch (error) {
      throw this.wrapFailure(error);
    }
  }

  async close(): Promise<void> {
    // Bounded close (DS-2): each leg races the request timeout budget;
    // on expiry we still proceed to the transport leg, which terminates
    // the child. Cancellation of the underlying SDK request is DS-4
    // (deferred) — this only bounds the wait.
    try {
      await withTimeout(this.client.close(), this.requestTimeoutMs, "MCP client close");
    } catch {
      // Peer may already be gone, or wedged past the bound.
    }
    try {
      await withTimeout(this.transport.close(), this.requestTimeoutMs, "MCP transport close");
    } catch {
      // Peer may already be gone, or wedged past the bound.
    }
  }

  stderrTail(): string {
    return this.stderrText;
  }
}
