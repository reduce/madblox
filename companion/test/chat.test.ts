import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { StudioMcpBroker } from "../src/broker";
import { assembleSelectionContext, runChatTurn, type ToolExecutor } from "../src/chatTurn";
import { startBrokerHttpServer } from "../src/httpServer";
import {
  FakeProvider,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  type FetchLike,
} from "../src/providers";
import { classifyTool } from "../src/toolClassification";

/**
 * Headless #3 tests: classification, approval modes, selection
 * context, provider probes (fakes only — no real agent turns), the
 * gated HTTP tools/call endpoint, and fake-provider end-to-end turns
 * against the stub MCP server.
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

test("classification: taxonomy reads, writes, publish-class, unknown defaults write", () => {
  for (const name of [
    "list_roblox_studios", "get_studio_state", "search_game_tree", "inspect_instance",
    "script_read", "script_search", "script_grep", "get_console_output",
    "screen_capture", "http_get", "search_asset", "list_place",
  ]) {
    assert.equal(classifyTool(name), "read", name);
  }
  for (const name of [
    "multi_edit", "execute_luau", "start_stop_play", "user_keyboard_input",
    "character_navigation", "subagent", "generate_mesh", "insert_asset",
    "upload_image", "store_image", "open_place", "save_place", "close_place",
    "submit_feedback", "open_cloud_invoke",
  ]) {
    assert.equal(classifyTool(name), "write", name);
  }
  assert.equal(classifyTool("some_future_tool"), "write");
  assert.equal(classifyTool(""), "write");
});

test("read_only mode: reads allowed, writes denied with diagnostic, executor untouched", async () => {
  const gate = new ApprovalGate({ mode: "read_only" });
  const calls: string[] = [];
  const executor: ToolExecutor = async (name) => { calls.push(name); return "ok"; };
  const read = await gate.run("script_read", {}, () => executor("script_read", {}));
  assert.equal(read.allowed, true);
  const write = await gate.run("multi_edit", {}, () => executor("multi_edit", {}));
  assert.equal(write.allowed, false);
  assert.equal(write.decision.diagnostic?.code, "TOOL_WRITE_DENIED_READ_ONLY");
  assert.deepEqual(calls, ["script_read"]);
});

test("approve_edits: approve allows, deny/timeout/no-callback/error all deny", async () => {
  const yes = new ApprovalGate({ mode: "approve_edits", approve: async () => true });
  assert.equal((await yes.decide("multi_edit", {})).allowed, true);

  const no = new ApprovalGate({ mode: "approve_edits", approve: async () => false });
  const denied = await no.decide("multi_edit", {});
  assert.equal(denied.allowed, false);
  assert.equal(denied.diagnostic?.code, "TOOL_APPROVAL_DENIED");

  const none = new ApprovalGate({ mode: "approve_edits" });
  assert.equal((await none.decide("multi_edit", {})).diagnostic?.code, "TOOL_APPROVAL_UNAVAILABLE");

  const slow = new ApprovalGate({ mode: "approve_edits", timeoutMs: 30, approve: () => new Promise<boolean>(() => undefined) });
  const timedOut = await slow.decide("multi_edit", {});
  assert.equal(timedOut.allowed, false);
  assert.equal(timedOut.diagnostic?.code, "TOOL_APPROVAL_TIMEOUT");

  const boom = new ApprovalGate({ mode: "approve_edits", approve: async () => { throw new Error("ui gone"); } });
  assert.equal((await boom.decide("multi_edit", {})).diagnostic?.code, "TOOL_APPROVAL_ERROR");

  // Reads never consult the callback in any mode.
  let consulted = false;
  const readGate = new ApprovalGate({ mode: "approve_edits", approve: async () => { consulted = true; return false; } });
  assert.equal((await readGate.decide("inspect_instance", {})).allowed, true);
  assert.equal(consulted, false);
});

test("full_auto: writes allowed without callback; unknown tool allowed with warn diagnostic", async () => {
  const gate = new ApprovalGate({ mode: "full_auto" });
  assert.equal((await gate.decide("multi_edit", {})).allowed, true);
  const unknown = await gate.decide("brand_new_tool", {});
  assert.equal(unknown.allowed, true);
  assert.equal(unknown.toolClass, "write");
  assert.equal(unknown.diagnostic?.code, "TOOL_UNKNOWN_TOOL_WRITE_CLASS");
});

test("selection context assembly uses only read-class calls vs the stub", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    assert.equal(broker.state, "ready");
    const seen: string[] = [];
    const executor: ToolExecutor = async (name, args) => {
      seen.push(name);
      return broker.callTool(name, args);
    };
    const ctx = await assembleSelectionContext(
      [{ ref: "ServerScriptService/Hello", className: "Script" }],
      executor,
    );
    assert.deepEqual(seen, ["inspect_instance", "script_read"]);
    assert.ok(seen.every((n) => classifyTool(n) === "read"));
    assert.equal(ctx.diagnostics.length, 0);
    assert.match(ctx.text, /ServerScriptService\/Hello/);
    assert.match(ctx.text, /stub source/);
  } finally {
    await broker.stop();
  }
});

test("fake-provider turn: approve path applies the write to the stub, deny path leaves it untouched", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    const applied: string[] = [];
    const executor: ToolExecutor = async (name, args) => {
      const result = await broker.callTool(name, args);
      if (name === "multi_edit") applied.push(name);
      return result;
    };
    const scripted = () => new FakeProvider([{
      text: "proposing edit",
      toolCalls: [{
        toolName: "multi_edit",
        args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] },
      }],
    }]);

    const approved = await runChatTurn({
      prompt: "change a to b",
      selection: [{ ref: "ServerScriptService/Hello", className: "Script" }],
      provider: scripted(),
      gate: new ApprovalGate({ mode: "approve_edits", approve: async () => true }),
      executor,
    });
    assert.equal(approved.steps.length, 1);
    assert.equal(approved.steps[0]?.allowed, true);
    assert.match(approved.steps[0]?.summary ?? "", /Hello/);
    assert.deepEqual(applied, ["multi_edit"]);
    assert.match(JSON.stringify(approved.steps[0]?.result ?? ""), /applied/);

    const deniedTurn = await runChatTurn({
      prompt: "change a to b",
      selection: [],
      provider: scripted(),
      gate: new ApprovalGate({ mode: "read_only" }),
      executor,
    });
    assert.equal(deniedTurn.steps[0]?.allowed, false);
    assert.equal(deniedTurn.steps[0]?.diagnostic?.code, "TOOL_WRITE_DENIED_READ_ONLY");
    assert.deepEqual(applied, ["multi_edit"], "deny path must not apply another write");
  } finally {
    await broker.stop();
  }
});

test("HTTP tools/call: gated by mode, classified, denials are 403 diagnostics", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    const post = async (port: number, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as { toolClass?: string; allowed?: boolean; error?: { code?: string }; result?: unknown } };
    };

    const ro = await startBrokerHttpServer(broker, { approvalMode: "read_only" });
    try {
      const read = await post(ro.port, { name: "script_read", arguments: { path: "x" } });
      assert.equal(read.status, 200);
      assert.equal(read.body.toolClass, "read");
      const write = await post(ro.port, { name: "multi_edit", arguments: { path: "x" } });
      assert.equal(write.status, 403);
      assert.equal(write.body.allowed, false);
      assert.equal(write.body.error?.code, "TOOL_WRITE_DENIED_READ_ONLY");
      const bad = await post(ro.port, { arguments: {} });
      assert.equal(bad.status, 400);
    } finally {
      await ro.close();
    }

    const auto = await startBrokerHttpServer(broker, { approvalMode: "full_auto" });
    try {
      const write = await post(auto.port, { name: "multi_edit", arguments: { path: "x", edits: [] } });
      assert.equal(write.status, 200);
      assert.equal(write.body.toolClass, "write");
      assert.match(JSON.stringify(write.body.result ?? ""), /applied/);
      const unknown = await post(auto.port, { name: "future_tool", arguments: {} });
      assert.equal(unknown.status, 200);
      assert.equal(unknown.body.toolClass, "write");
    } finally {
      await auto.close();
    }
  } finally {
    await broker.stop();
  }
});

test("provider probes (auth-aware, supersedes version-only): missing != present-but-signed-out != ready; openai-compatible via fake fetch", async () => {
  // Missing binary: install remedy, PROVIDER_NOT_FOUND (unchanged).
  const missing = new SpawnCliProvider({ kind: "codex", command: "/nonexistent/madblox-no-such-cli" });
  const missingProbe = await missing.probe();
  assert.equal(missingProbe.ok, false);
  assert.equal(missingProbe.diagnostic?.code, "PROVIDER_NOT_FOUND");
  assert.match(missingProbe.diagnostic?.hint ?? "", /install/i);

  // Ready fixture: every probe command succeeds -> probe ok with version.
  const ready = new SpawnCliProvider({
    kind: "claude_code",
    command: "fake-claude",
    runner: async () => ({ exitCode: 0, stdout: "fake-cli 9.9\n", stderr: "" }),
  });
  const readyProbe = await ready.probe();
  assert.equal(readyProbe.ok, true, readyProbe.message);
  assert.match(readyProbe.version ?? "", /9\.9/);

  // Present-but-signed-out fixture (AUTH-AWARE, approvals OPEN-2(b)):
  // --version exits 0, but the auth/turn leg fails signed-out. Probe must
  // NOT report ready-for-turns on --version alone, must NOT code this
  // PROVIDER_NOT_FOUND / install, and must name sign-in as the remedy.
  // This supersedes the former version-only expectation at this site.
  const signedOut = new SpawnCliProvider({
    kind: "claude_code",
    command: "fake-claude",
    runner: async (_command, args) => args.includes("--version")
      ? { exitCode: 0, stdout: "fake-cli 9.9\n", stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "Not logged in. 401: run `login` first (sign in to continue)" },
  });
  const signedOutProbe = await signedOut.probe();
  assert.equal(signedOutProbe.ok, false, "signed-out CLI must not probe ready-for-turns");
  assert.notEqual(signedOutProbe.diagnostic?.code, "PROVIDER_NOT_FOUND", "signed-out is distinct from missing");
  const signedOutText = `${signedOutProbe.message} ${signedOutProbe.diagnostic?.message ?? ""} ${signedOutProbe.diagnostic?.hint ?? ""}`;
  assert.match(signedOutText, /sign in|logged in|login/i, `signed-out probe must name sign-in remedy: ${signedOutText}`);

  const seenAuth: Array<string | undefined> = [];
  const fakeFetch: FetchLike = async (_url, init) => {
    seenAuth.push(init.headers.authorization);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: "local-model" }] }),
    };
  };
  const local = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", fetchImpl: fakeFetch });
  const localProbe = await local.probe();
  assert.equal(localProbe.ok, true);
  assert.equal(localProbe.version, "local-model");
  assert.deepEqual(seenAuth, [undefined], "no-key local endpoint sends no Authorization header");
});

test("spawn CLI proposeTurn parses tool calls from an injected runner (no real CLI turn)", async () => {
  const provider = new SpawnCliProvider({
    kind: "codex",
    command: "codex",
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ text: "hi", toolCalls: [{ toolName: "script_read", args: { path: "x" } }] }),
      stderr: "",
    }),
  });
  const turn = await provider.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: ["script_read"] });
  assert.equal(turn.toolCalls[0]?.toolName, "script_read");
});
