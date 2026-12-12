import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

/**
 * Fake Blender MCP stdio server (issue #7 test fixture, owned by the
 * blender slice — deliberately NOT the shared studio stub).
 *
 * Spawned as `node dist/test/blenderStubMcp.js`. Env controls:
 *   BLENDER_STUB_MODE=exit        die immediately (broken sidecar)
 *   BLENDER_STUB_TRIANGLES=<n>    triangleCount reported on generate/export
 *   BLENDER_STUB_MARKER=<path>    append a line per generate call (deny proofs)
 *   BLENDER_STUB_GENERATE_FAILS=<n> first n generate calls return an error
 */

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS: unknown[] = [
  {
    name: "generate_model",
    description: "Fake: generate a model file from a prompt.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" }, name: { type: "string" }, format: { type: "string" } },
      required: ["prompt"],
    },
  },
  {
    name: "export_model",
    description: "Fake: export a generated model to GLB/FBX.",
    inputSchema: {
      type: "object",
      properties: { filePath: { type: "string" }, format: { type: "string" } },
      required: ["filePath", "format"],
    },
  },
];

let generateCalls = 0;

function triangles(): number {
  const raw = process.env.BLENDER_STUB_TRIANGLES;
  const n = raw ? Number(raw) : 1200;
  return Number.isFinite(n) ? n : 1200;
}

function generateFails(): number {
  const n = Number(process.env.BLENDER_STUB_GENERATE_FAILS ?? "0");
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function handle(req: JsonRpcRequest): void {
  const id = req.id ?? null;
  const method = req.method ?? "";
  const params = req.params ?? {};

  if (method.startsWith("notifications/")) return;

  switch (method) {
    case "initialize": {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "fake-blender-mcp", version: "0.0.1" },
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
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (toolName === "generate_model") {
        generateCalls += 1;
        const marker = process.env.BLENDER_STUB_MARKER;
        if (marker) {
          try {
            appendFileSync(marker, `generate ${generateCalls}\n`);
          } catch {
            // Marker is best-effort evidence for tests.
          }
        }
        if (generateCalls <= generateFails()) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "fake blender: generation failed" }],
            },
          });
          return;
        }
        const format = typeof args.format === "string" ? args.format : "glb";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  filePath: `/tmp/madblox-blender-stub/model.${format}`,
                  triangleCount: triangles(),
                }),
              },
            ],
          },
        });
      } else if (toolName === "export_model") {
        const format = typeof args.format === "string" ? args.format : "glb";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  filePath: `/tmp/madblox-blender-stub/model-export.${format}`,
                  triangleCount: triangles(),
                }),
              },
            ],
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `unknown fake blender tool: ${toolName}` }],
          },
        });
      }
      return;
    }
    default: {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      });
    }
  }
}

if (process.env.BLENDER_STUB_MODE === "exit") {
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed) as JsonRpcRequest);
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "parse error" },
    });
  }
});
