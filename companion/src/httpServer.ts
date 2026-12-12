import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BrokerNotReadyError, type StudioMcpBroker } from "./broker";
import type { Diagnostic } from "./diagnostics";

/**
 * Loopback HTTP bridge in front of {@link StudioMcpBroker}.
 *
 * Binds to 127.0.0.1 ONLY (any other host is refused): the broker must
 * never be reachable from the network, and it handles no credentials.
 *
 * Endpoints (this slice is list/pick/diagnose only — there is
 * deliberately no tools/call endpoint):
 *   GET  /health          { ok, state, selectedStudioId }
 *   GET  /diagnostics     { diagnostics, state, helperPath }
 *   GET  /sessions        { sessions, selectedStudioId, diagnostics }
 *   POST /sessions/refresh  same shape, after re-listing from Studio
 *   POST /sessions/select { studioId } -> selection, or 404 diagnostic
 *   GET  /tools           { tools } or 503 + diagnostic
 *   POST /refresh         diagnostics + sessions + tools in one shot
 *
 * Failures are JSON diagnostics with 4xx/5xx statuses — never hangs:
 * broker calls carry their own timeouts and every handler is guarded.
 */

export interface BrokerHttpHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

export interface BrokerHttpOptions {
  port?: number;
  host?: string;
}

const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, "::1": true, localhost: true };
const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendErrorDiagnostic(res: ServerResponse, status: number, diagnostic: Diagnostic): void {
  sendJson(res, status, { error: diagnostic, diagnostics: [diagnostic] });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }
  return JSON.parse(text) as unknown;
}

function internalErrorDiagnostic(prefix: string, error: unknown): Diagnostic {
  return {
    code: "INTERNAL_ERROR",
    severity: "error",
    message: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
    hint: "This is a companion bug, not a Studio problem. The broker stayed up; retry or restart the companion.",
  };
}

export async function startBrokerHttpServer(
  broker: StudioMcpBroker,
  options: BrokerHttpOptions = {},
): Promise<BrokerHttpHandle> {
  const host = options.host ?? "127.0.0.1";
  if (LOOPBACK_HOSTS[host] !== true) {
    throw new Error(`Refusing to bind non-loopback host "${host}": the Studio MCP broker is loopback-only.`);
  }
  const requestedPort = options.port ?? 0;

  const sessionsBody = () => ({
    sessions: broker.registry.list(),
    selectedStudioId: broker.registry.selectedId(),
    diagnostics: broker.diagnostics(),
  });

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendErrorDiagnostic(res, 500, internalErrorDiagnostic("Request failed", error));
      } else {
        res.end();
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const route = url.pathname;

    try {
      if (method === "GET" && route === "/health") {
        sendJson(res, 200, {
          ok: true,
          state: broker.state,
          selectedStudioId: broker.registry.selectedId(),
        });
        return;
      }

      if (method === "GET" && route === "/diagnostics") {
        sendJson(res, 200, {
          diagnostics: broker.diagnostics(),
          state: broker.state,
          helperPath: broker.helperPath(),
        });
        return;
      }

      if (method === "GET" && route === "/sessions") {
        sendJson(res, 200, sessionsBody());
        return;
      }

      if (method === "POST" && route === "/sessions/refresh") {
        await broker.refreshSessions();
        sendJson(res, 200, sessionsBody());
        return;
      }

      if (method === "POST" && route === "/sessions/select") {
        const body = await readJsonBody(req);
        const studioId =
          body !== null && typeof body === "object"
            ? (body as Record<string, unknown>).studioId
            : undefined;
        if (typeof studioId !== "string" || studioId.length === 0) {
          sendErrorDiagnostic(res, 400, {
            code: "UNKNOWN_STUDIO_ID",
            severity: "error",
            message: "Request body must be JSON with a non-empty string \"studioId\".",
            hint: "GET /sessions to list valid studio_id values, then POST the intended one.",
          });
          return;
        }
        if (!broker.selectSession(studioId)) {
          sendErrorDiagnostic(res, 404, {
            code: "UNKNOWN_STUDIO_ID",
            severity: "error",
            message: `No open Studio session with studio_id "${studioId}".`,
            hint: "GET /sessions (or POST /sessions/refresh) to list current studio_id values; never guess an id.",
          });
          return;
        }
        sendJson(res, 200, {
          selectedStudioId: broker.registry.selectedId(),
          session: broker.registry.selected(),
          diagnostics: broker.diagnostics(),
        });
        return;
      }

      if (method === "GET" && route === "/tools") {
        const force = url.searchParams.get("refresh") === "1";
        const tools = await broker.listTools(force);
        sendJson(res, 200, { tools, diagnostics: broker.diagnostics() });
        return;
      }

      if (method === "POST" && route === "/refresh") {
        await broker.refreshSessions();
        const tools = await broker.listTools(true);
        sendJson(res, 200, {
          state: broker.state,
          helperPath: broker.helperPath(),
          diagnostics: broker.diagnostics(),
          sessions: broker.registry.list(),
          selectedStudioId: broker.registry.selectedId(),
          tools,
        });
        return;
      }

      sendErrorDiagnostic(res, 404, {
        code: "NOT_FOUND",
        severity: "warn",
        message: `No route for ${method} ${route}.`,
        hint: "Available: GET /health, GET /diagnostics, GET /sessions, POST /sessions/refresh, POST /sessions/select, GET /tools, POST /refresh.",
      });
    } catch (error) {
      if (error instanceof BrokerNotReadyError) {
        sendErrorDiagnostic(res, 503, error.diagnostic);
        return;
      }
      sendErrorDiagnostic(res, 500, internalErrorDiagnostic("Request failed", error));
    }
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Broker HTTP server did not bind to a TCP port.");
  }

  return {
    server,
    host,
    port: address.port,
    url: `http://${host}:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Drop idle keep-alive sockets so close does not stall shutdown.
        server.closeIdleConnections?.();
      }),
  };
}
