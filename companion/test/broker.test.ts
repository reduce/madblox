import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { BrokerNotReadyError, StudioMcpBroker } from "../src/broker";
import { startBrokerHttpServer } from "../src/httpServer";
import { parseStudioList } from "../src/sessions";

/**
 * Headless broker tests against the stub stdio MCP server fixture
 * (test/stubMcp.ts). No Electron GUI, no real Studio required.
 * The live-Studio criterion stays blocked (no Studio on this machine);
 * see companion/README.md and docs/decisions/001-studio-mcp-spike.md.
 */

const STUB_SERVER = join(__dirname, "stubMcp.js");

function stubBroker(
  extraEnv: Record<string, string> = {},
  timeoutMs = 3000,
): StudioMcpBroker {
  return new StudioMcpBroker({
    command: process.execPath,
    args: [STUB_SERVER],
    env: { ...process.env, ...extraEnv },
    requestTimeoutMs: timeoutMs,
  });
}

// Real-timer exception: these are integration tests against a real spawned
// subprocess whose own timeouts are wall-clock — the behavior under test is
// literally "settles promptly, never hangs", so deterministic/fake time
// cannot substitute. This helper only bounds the wait; it never sleeps.
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function codes(broker: StudioMcpBroker): string[] {
  return broker.diagnostics().map((d) => d.code);
}

test("broker lists tools from the stub MCP server", async () => {
  const broker = stubBroker();
  try {
    await within(broker.start(), 8000, "start");
    assert.equal(broker.state, "ready");
    const tools = await broker.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("list_roblox_studios"), `missing list_roblox_studios in ${names}`);
    assert.ok(names.includes("get_studio_state"), `missing get_studio_state in ${names}`);
    assert.ok(names.includes("multi_edit"), `missing multi_edit in ${names}`);
  } finally {
    await broker.stop();
  }
});

test("session picker distinguishes multiple stub sessions", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    const sessions = await broker.refreshSessions();
    assert.equal(sessions.length, 2);

    const alpha = broker.registry.get("stub-studio-a");
    const beta = broker.registry.get("stub-studio-b");
    assert.equal(alpha?.name, "Alpha Place");
    assert.equal(beta?.name, "Beta Place");

    assert.equal(broker.selectSession("stub-studio-a"), true);
    assert.equal(broker.registry.selectedId(), "stub-studio-a");
    assert.equal(broker.selectSession("stub-studio-b"), true);
    assert.equal(broker.registry.selectedId(), "stub-studio-b");

    // Unknown ids are refused and the selection is unchanged.
    assert.equal(broker.selectSession("stub-studio-nope"), false);
    assert.equal(broker.registry.selectedId(), "stub-studio-b");

    const multiple = broker.diagnostics().find((d) => d.code === "MULTIPLE_SESSIONS");
    assert.ok(multiple, "expected a MULTIPLE_SESSIONS diagnostic");
    assert.ok(multiple.message.includes("stub-studio-a"));
    assert.ok(multiple.message.includes("stub-studio-b"));
  } finally {
    await broker.stop();
  }
});

test("missing helper binary yields a diagnostic, not a hang or crash", async () => {
  const missing = "/nonexistent/definitely-not-here/StudioMCP";
  const broker = new StudioMcpBroker({
    command: missing,
    env: { ...process.env, MADBLOX_STUDIO_MCP_PATH: missing },
    requestTimeoutMs: 2000,
  });
  const diagnostics = await within(broker.start(), 5000, "start with missing helper");
  assert.equal(broker.state, "failed");
  assert.ok(
    diagnostics.some((d) => d.code === "HELPER_MISSING"),
    `expected HELPER_MISSING, got ${diagnostics.map((d) => d.code).join(",")}`,
  );
  await assert.rejects(broker.listTools(), BrokerNotReadyError);
});

test("no open sessions yields a NO_SESSIONS diagnostic", async () => {
  const broker = stubBroker({ STUB_MCP_SESSIONS: "[]" });
  try {
    await broker.start();
    const sessions = await broker.refreshSessions();
    assert.equal(sessions.length, 0);
    assert.ok(codes(broker).includes("NO_SESSIONS"));
  } finally {
    await broker.stop();
  }
});

test("helper that exits immediately yields a diagnostic quickly", async () => {
  const broker = stubBroker({ STUB_MCP_MODE: "exit" }, 3000);
  try {
    const diagnostics = await within(broker.start(), 8000, "start with dying helper");
    assert.equal(broker.state, "failed");
    const diagCodes = diagnostics.map((d) => d.code);
    assert.ok(
      diagCodes.includes("HELPER_NOT_RESPONDING") ||
        diagCodes.includes("HELPER_STALE_OR_INCOMPATIBLE"),
      `expected not-responding/stale diagnostic, got ${diagCodes.join(",")}`,
    );
  } finally {
    await broker.stop();
  }
});

test("HTTP bridge binds loopback only and serves tools/sessions/diagnostics", async () => {
  const broker = stubBroker();
  let http: Awaited<ReturnType<typeof startBrokerHttpServer>> | null = null;
  try {
    await broker.start();
    await broker.refreshSessions();

    // Non-loopback binds are refused outright.
    await assert.rejects(
      startBrokerHttpServer(broker, { host: "0.0.0.0", port: 0 }),
      /loopback-only/,
    );

    http = await startBrokerHttpServer(broker, { port: 0 });
    assert.equal(http.host, "127.0.0.1");

    const toolsRes = await fetch(`${http.url}/tools`);
    assert.equal(toolsRes.status, 200);
    const toolsBody = (await toolsRes.json()) as { tools: { name: string }[] };
    assert.ok(toolsBody.tools.some((t) => t.name === "list_roblox_studios"));

    const sessionsRes = await fetch(`${http.url}/sessions`);
    assert.equal(sessionsRes.status, 200);
    const sessionsBody = (await sessionsRes.json()) as {
      sessions: { studioId: string }[];
      selectedStudioId: string | null;
    };
    assert.equal(sessionsBody.sessions.length, 2);
    assert.equal(sessionsBody.selectedStudioId, null);

    const selectRes = await fetch(`${http.url}/sessions/select`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ studioId: "stub-studio-b" }),
    });
    assert.equal(selectRes.status, 200);
    const selectBody = (await selectRes.json()) as { selectedStudioId: string };
    assert.equal(selectBody.selectedStudioId, "stub-studio-b");

    const bogusRes = await fetch(`${http.url}/sessions/select`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ studioId: "stub-studio-nope" }),
    });
    assert.equal(bogusRes.status, 404);

    const diagRes = await fetch(`${http.url}/diagnostics`);
    assert.equal(diagRes.status, 200);
    const diagBody = (await diagRes.json()) as { diagnostics: { code: string }[] };
    assert.ok(diagBody.diagnostics.some((d) => d.code === "MULTIPLE_SESSIONS"));
  } finally {
    await http?.close().catch(() => undefined);
    await broker.stop();
  }
});

test("parseStudioList accepts the plausible MCP result shapes", () => {
  const fromStructured = parseStudioList({
    structuredContent: { studios: [{ studio_id: "x1", place_name: "Place X" }] },
  });
  assert.deepEqual(
    fromStructured.map((s) => [s.studioId, s.name]),
    [["x1", "Place X"]],
  );

  const fromText = parseStudioList({
    content: [{ type: "text", text: '[{"id":"y2","name":"Place Y"}]' }],
  });
  assert.deepEqual(
    fromText.map((s) => [s.studioId, s.name]),
    [["y2", "Place Y"]],
  );

  const bare = parseStudioList([{ studioId: "z3" }]);
  assert.deepEqual(bare.map((s) => s.studioId), ["z3"]);
  assert.equal(bare[0]?.name, "z3");

  // Entries without any id are skipped — never guess a target.
  assert.deepEqual(parseStudioList([{ name: "no id here" }]), []);
  assert.deepEqual(parseStudioList(null), []);
});
