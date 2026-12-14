import assert from "node:assert/strict";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { StudioMcpBroker } from "../src/broker";
import { startBrokerHttpServer, type BrokerHttpHandle } from "../src/httpServer";

/**
 * Wave 1 BF-BC regressions (BC-1, BC-2):
 * - BC-1: malformed percent-encoding in a job-id path segment is a client
 *   error (400 INVALID_REQUEST), never a 500 INTERNAL_ERROR.
 * - BC-2: /tools/call with non-object `arguments` is rejected with 400 and
 *   the tool is never executed (no coercion to {} behind the caller's back).
 *
 * Headless against the stub stdio MCP server fixture (test/stubMcp.ts),
 * same pattern as broker.test.ts / chat.test.ts. Raw http.request is used
 * for the BC-1 paths so the malformed percent-encoding reaches the server
 * byte-for-byte, un-normalised by a URL parser.
 */

const STUB_SERVER = join(__dirname, "stubMcp.js");

function stubBroker(): StudioMcpBroker {
  return new StudioMcpBroker({
    command: process.execPath,
    args: [STUB_SERVER],
    env: { ...process.env },
    requestTimeoutMs: 3000,
  });
}

interface SeenCall {
  name: string;
  args: { [key: string]: unknown };
}

interface DiagBody {
  error?: { code?: string; message?: string };
  allowed?: boolean;
}

/** Run `fn` against a started stub broker + HTTP server (full_auto, so a
 * valid call executes without prompting), with a counting wrapper on
 * broker.callTool so tests can prove (non-)execution. */
async function withServer(fn: (ctx: { base: string; port: number; calls: SeenCall[] }) => unknown) {
  const broker = stubBroker();
  const calls: SeenCall[] = [];
  const original = broker.callTool.bind(broker);
  broker.callTool = async (name, args) => {
    calls.push({ name, args });
    return original(name, args);
  };
  let http: BrokerHttpHandle | null = null;
  try {
    await broker.start();
    http = await startBrokerHttpServer(broker, { port: 0, approvalMode: "full_auto" });
    await fn({ base: http.url, port: http.port, calls });
  } finally {
    await http?.close().catch(() => undefined);
    await broker.stop();
  }
}

interface RawResult { status: number; body: DiagBody }
/** Raw GET so a malformed percent-encoded path reaches the server verbatim. */
async function rawGet(port: number, path: string) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: DiagBody = {};
        try { body = JSON.parse(text) as DiagBody; } catch { body = { error: { message: text } }; }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

test("BC-1: malformed percent-encoding in asset job id returns 400 INVALID_REQUEST, not 500", async () => {
  await withServer(async ({ port }) => {
    for (const path of ["/assets/jobs/%E0%A4%A", "/assets/jobs/%"]) {
      const res = (await rawGet(port, path)) as RawResult;
      assert.equal(res.status, 400, path + " -> " + res.status + " " + JSON.stringify(res.body));
      assert.equal(res.body.error?.code, "INVALID_REQUEST", path);
    }
  });
});

test("BC-1: malformed percent-encoding in animation job id returns 400 INVALID_REQUEST, not 500", async () => {
  await withServer(async ({ port }) => {
    for (const path of ["/animation/jobs/%E0%A4%A", "/animation/jobs/%"]) {
      const res = (await rawGet(port, path)) as RawResult;
      assert.equal(res.status, 400, path + " -> " + res.status + " " + JSON.stringify(res.body));
      assert.equal(res.body.error?.code, "INVALID_REQUEST", path);
    }
  });
});

test("BC-2: non-object tools/call arguments return 400 and never execute; valid object still executes", async () => {
  await withServer(async ({ base, calls }) => {
    const post = async (body: unknown) => {
      const res = await fetch(base + "/tools/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as DiagBody };
    };

    for (const badArgs of [[1, 2], "x", 42, null]) {
      const before = calls.length;
      const res = await post({ name: "list_roblox_studios", arguments: badArgs });
      assert.equal(res.status, 400, JSON.stringify(badArgs) + " -> " + res.status + " " + JSON.stringify(res.body));
      assert.equal(res.body.error?.code, "INVALID_REQUEST", JSON.stringify(badArgs));
      assert.equal(calls.length, before, "tool must not execute for arguments=" + JSON.stringify(badArgs));
    }
    assert.equal(calls.length, 0, "no malformed call may reach the executor");

    const ok = await post({ name: "list_roblox_studios", arguments: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.allowed, true);
    assert.equal(calls.length, 1, "valid object arguments must still execute (control)");
    assert.deepEqual(calls[0]?.args, {});
  });
});