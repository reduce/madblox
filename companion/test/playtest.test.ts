import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { StudioMcpBroker } from "../src/broker";
import { startBrokerHttpServer } from "../src/httpServer";
import { FakeProvider } from "../src/providers";
import {
  PlaytestController,
  runPlaytestFixLoop,
} from "../src/playtest";
import { classifyTool } from "../src/toolClassification";
import type { ToolExecutor } from "../src/chatTurn";

/**
 * Headless #4 tests: playtest session control over the broker,
 * evidence capture, approval gating of start/stop, and the bounded
 * fix loop — all against the stub MCP server (real Studio absent
 * on this machine; live criteria stay blocked, never faked).
 */

const STUB_SERVER = join(__dirname, "stubMcp.js");

function stubBroker(extraEnv: Record<string, string> = {}): StudioMcpBroker {
  return new StudioMcpBroker({
    command: process.execPath,
    args: [STUB_SERVER],
    env: { ...process.env, ...extraEnv },
    requestTimeoutMs: 3000,
  });
}

function controllerFor(
  broker: StudioMcpBroker,
  gate: ApprovalGate,
  calls?: string[],
): PlaytestController {
  const executor: ToolExecutor = async (name, args) => {
    calls?.push(name);
    return broker.callTool(name, args);
  };
  return new PlaytestController({
    executor,
    gate,
    listStudioIds: () => broker.registry.list().map((s) => s.studioId),
  });
}

const STUDIO_A = "stub-studio-a";

test("classification: play/input tools are write-class, screenshot/console are read", () => {
  for (const name of ["start_stop_play", "character_navigation", "user_keyboard_input", "user_mouse_input"]) {
    assert.equal(classifyTool(name), "write", name);
  }
  for (const name of ["screen_capture", "get_console_output", "get_studio_state"]) {
    assert.equal(classifyTool(name), "read", name);
  }
});

test("controller: start → evidence → stop against the stub session", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    await broker.refreshSessions();
    const calls: string[] = [];
    const controller = controllerFor(broker, new ApprovalGate({ mode: "full_auto" }), calls);

    const started = await controller.start({ studioId: STUDIO_A, scenario: "click BuyButton" });
    assert.equal(started.ok, true, started.diagnostic?.message);
    assert.equal(started.session?.status, "running");

    const captured = await controller.captureEvidence(started.session?.id as string);
    assert.equal(captured.ok, true, captured.diagnostics.map((d) => d.message).join("; "));
    assert.ok(captured.evidence?.consoleLines.some((l) => l.includes("balance")), JSON.stringify(captured.evidence?.consoleLines));
    assert.match(JSON.stringify(captured.evidence?.screenshotResult ?? ""), /c3R1YmpwZWdkYXRh/);
    assert.match(captured.evidence?.text ?? "", /Playtest evidence/);
    assert.match(captured.evidence?.text ?? "", /balance/);

    const stopped = await controller.stop(started.session?.id as string);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.session?.status, "stopped");
    assert.deepEqual(calls, ["start_stop_play", "get_console_output", "screen_capture", "start_stop_play"]);
  } finally {
    await broker.stop();
  }
});

test("controller: read_only mode denies start and never reaches the executor", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    await broker.refreshSessions();
    const calls: string[] = [];
    const controller = controllerFor(broker, new ApprovalGate({ mode: "read_only" }), calls);

    const started = await controller.start({ studioId: STUDIO_A });
    assert.equal(started.ok, false);
    assert.equal(started.diagnostic?.code, "TOOL_WRITE_DENIED_READ_ONLY");
    assert.deepEqual(calls, []);
    assert.equal(controller.listSessions().length, 0);
  } finally {
    await broker.stop();
  }
});

test("controller: unknown studio_id is a diagnostic before gate/executor", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    await broker.refreshSessions();
    const calls: string[] = [];
    const controller = controllerFor(broker, new ApprovalGate({ mode: "full_auto" }), calls);

    const started = await controller.start({ studioId: "stub-studio-nope" });
    assert.equal(started.ok, false);
    assert.equal(started.diagnostic?.code, "UNKNOWN_STUDIO_ID");
    assert.match(started.diagnostic?.message ?? "", /stub-studio-nope/);
    assert.deepEqual(calls, []);
  } finally {
    await broker.stop();
  }
});

test("fix loop: failing playtest, one approved fix iteration, passing re-test", async () => {
  const broker = stubBroker({ STUB_MCP_PLAYTEST_FAIL: "1" });
  try {
    await broker.start();
    await broker.refreshSessions();
    const gate = new ApprovalGate({ mode: "approve_edits", approve: async () => true });
    const executor: ToolExecutor = (name, args) => broker.callTool(name, args);
    const provider = new FakeProvider([{
      text: "fixing the BuyButton handler",
      toolCalls: [{
        toolName: "multi_edit",
        args: { path: "ServerScriptService/BuyHandler", edits: [{ oldText: "a", newText: "b" }] },
      }],
    }]);
    const result = await runPlaytestFixLoop(
      {
        controller: controllerFor(broker, gate),
        gate,
        provider,
        executor,
        availableTools: ["multi_edit"],
      },
      {
        studioId: STUDIO_A,
        scenario: "click BuyButton, observe coin balance",
        expectedResult: "balance decreases by exactly 10",
      },
    );
    assert.equal(result.verdict, "PASS", JSON.stringify(result.diagnostics));
    assert.equal(result.fixIterationsUsed, 1);
    assert.equal(result.iterations.length, 2);
    assert.equal(result.iterations[0]?.verdict, "fail");
    assert.equal(result.iterations[1]?.verdict, "pass");
    assert.equal(result.session?.status, "stopped");
    assert.match(provider.inputs[0]?.prompt ?? "", /balance unchanged/);
    assert.match(provider.inputs[0]?.prompt ?? "", /Expected result: balance decreases/);
    assert.equal(result.iterations[0]?.fixTurn?.steps[0]?.allowed, true);
  } finally {
    await broker.stop();
  }
});

test("fix loop: cap exhaustion is EXHAUSTED, distinct from harness ERROR", async () => {
  const broker = stubBroker({ STUB_MCP_PLAYTEST_ALWAYS_FAIL: "1" });
  try {
    await broker.start();
    await broker.refreshSessions();
    const gate = new ApprovalGate({ mode: "full_auto" });
    const executor: ToolExecutor = (name, args) => broker.callTool(name, args);
    const fixTurn = () => ({
      text: "trying a fix",
      toolCalls: [{
        toolName: "multi_edit",
        args: { path: "ServerScriptService/BuyHandler", edits: [{ oldText: "a", newText: "b" }] },
      }],
    });
    const provider = new FakeProvider([fixTurn(), fixTurn(), fixTurn()]);
    const result = await runPlaytestFixLoop(
      {
        controller: controllerFor(broker, gate),
        gate,
        provider,
        executor,
        availableTools: ["multi_edit"],
      },
      {
        studioId: STUDIO_A,
        scenario: "click BuyButton, observe coin balance",
        expectedResult: "balance decreases by exactly 10",
        maxFixIterations: 2,
      },
    );
    assert.equal(result.verdict, "EXHAUSTED");
    assert.notEqual(result.verdict, "ERROR");
    assert.equal(result.maxFixIterations, 2);
    assert.equal(result.fixIterationsUsed, 2);
    assert.equal(result.iterations.length, 3, "initial run + one re-run per fix");
    assert.ok(result.iterations.every((i) => i.verdict === "fail"));
    assert.ok(result.diagnostics.some((d) => d.code === "PLAYTEST_FIX_LOOP_EXHAUSTED"));
    assert.equal(result.session?.status, "stopped");
  } finally {
    await broker.stop();
  }
});

test("HTTP playtest endpoints: start/evidence/status/stop, unknown studio, read_only denial", async () => {
  const broker = stubBroker();
  try {
    await broker.start();
    await broker.refreshSessions();

    const post = async (port: number, route: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as AnyBody };
    };

    const auto = await startBrokerHttpServer(broker, { approvalMode: "full_auto" });
    try {
      const unknown = await post(auto.port, "/playtest/start", { studioId: "stub-studio-nope" });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.error?.code, "UNKNOWN_STUDIO_ID");

      const started = await post(auto.port, "/playtest/start", { studioId: STUDIO_A });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const sessionId = started.body.session?.id as string;
      assert.equal(started.body.session?.status, "running");

      const evidence = await post(auto.port, "/playtest/evidence", { sessionId });
      assert.equal(evidence.status, 200, JSON.stringify(evidence.body));
      assert.ok(
        (evidence.body.evidence?.consoleLines ?? []).some((l: string) => l.includes("decreased balance")),
        JSON.stringify(evidence.body.evidence?.consoleLines),
      );

      const statusRes = await fetch(`${auto.url}/playtest/status?sessionId=${sessionId}`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as AnyBody;
      assert.equal(statusBody.session?.status, "running");

      const stopped = await post(auto.port, "/playtest/stop", { sessionId });
      assert.equal(stopped.status, 200);
      assert.equal(stopped.body.session?.status, "stopped");
    } finally {
      await auto.close();
    }

    const ro = await startBrokerHttpServer(broker, { approvalMode: "read_only" });
    try {
      const denied = await post(ro.port, "/playtest/start", { studioId: STUDIO_A });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error?.code, "TOOL_WRITE_DENIED_READ_ONLY");
    } finally {
      await ro.close();
    }
  } finally {
    await broker.stop();
  }
});

type AnyBody = {
  error?: { code?: string };
  session?: { id?: string; status?: string };
  evidence?: { consoleLines?: string[] };
};
