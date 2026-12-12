import { createInterface } from "node:readline";

/**
 * Test double for the official Studio MCP helper: a newline-delimited
 * JSON-RPC 2.0 MCP server on stdio, exactly like the real helper's
 * transport. Spawned by tests as `node dist/test/stubMcp.js`.
 *
 * Env controls:
 *   STUB_MCP_MODE      "exit" (die immediately, like a stale/broken
 *                      helper) | "garbage" (speak non-JSON) | unset (normal)
 *   STUB_MCP_SESSIONS  JSON array returned by list_roblox_studios
 *                      (default: two stub sessions, alpha + beta)
 */

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

const DEFAULT_SESSIONS: unknown[] = [
  { studio_id: "stub-studio-a", name: "Alpha Place" },
  { studio_id: "stub-studio-b", name: "Beta Place" },
];

function sessions(): unknown[] {
  const raw = process.env.STUB_MCP_SESSIONS;
  if (!raw) {
    return DEFAULT_SESSIONS;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const TOOLS: unknown[] = [
  {
    name: "list_roblox_studios",
    description: "List open Roblox Studio sessions (stub)",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_studio_state",
    description: "Get the state of a Studio session (stub)",
    inputSchema: {
      type: "object",
      properties: { studio_id: { type: "string" } },
    },
  },
  {
    name: "multi_edit",
    description: "Edit scripts in a Studio session (stub; never invoked by tests)",
    inputSchema: { type: "object", properties: {} },
  },
];

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function handle(req: JsonRpcRequest): void {
  const id = req.id ?? null;
  const method = req.method ?? "";
  const params = req.params ?? {};

  if (method.startsWith("notifications/")) {
    return; // Notifications have no response.
  }

  switch (method) {
    case "initialize": {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            typeof params.protocolVersion === "string"
              ? params.protocolVersion
              : "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "stub-studio-mcp", version: "0.0.1" },
        },
      });
      return;
    }
    case "ping": {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    case "tools/list": {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name : "";
      if (toolName === "list_roblox_studios") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(sessions()) }],
          },
        });
      } else if (toolName === "multi_edit") {
        const argRec = (params.arguments ?? {}) as { [key: string]: unknown };
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ applied: true, arguments: argRec }) }],
          },
        });
      } else if (toolName === "script_read") {
        const argRec = (params.arguments ?? {}) as { [key: string]: unknown };
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ path: argRec.path ?? null, source: "-- stub source" }) }],
          },
        });
      } else if (toolName === "inspect_instance") {
        const argRec = (params.arguments ?? {}) as { [key: string]: unknown };
        const p = typeof argRec.path === "string" ? argRec.path : "stub";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ path: p, className: "Script", Name: p }) }],
          },
        });
      } else if (toolName === "search_game_tree") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify([{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }] }]) }],
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stub ok" }] },
        });
      }
      return;
    }
    default: {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  }
}

const mode = process.env.STUB_MCP_MODE;
if (mode === "exit") {
  process.stderr.write("stub-studio-mcp: exiting immediately (STUB_MCP_MODE=exit)\n");
  process.exit(3);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  if (mode === "garbage") {
    process.stdout.write("this is not json-rpc\n");
    return;
  }
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    return;
  }
  handle(req);
});
