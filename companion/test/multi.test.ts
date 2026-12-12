import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { StudioMcpBroker } from "../src/broker";
import { startBrokerHttpServer } from "../src/httpServer";
import { MultiPlaytestController, PlaytestController } from "../src/playtest";
import type { ToolExecutor } from "../src/chatTurn";

/**
 * Headless #9 tests: multi-client playtest over a fake multi-session
 * executor (distinct studio targets, per-client evidence), aggregate
 * verdict math, and the loopback HTTP surface against the stub MCP.
 * Live Studio remains blocked on this machine — never faked.
 */

const STUB_SERVER = join(__dirname, "stubMcp.js");
const STUDIOS = ["studio-a", "studio-b", "studio-c"];

/** Fake executor scripting per-studio console outcomes. */
function fakeExecutor(consoleByStudio: { [key: string]: string[] }, calls: string[]): ToolExecutor {
  return async (name, args) => {
    calls.push(`${name}:${String(args.studio_id ?? "")}`);
    if (name === "start_stop_play") {
      return { content: [{ type: "text", text: JSON.stringify({ playing: args.is_start === true }) }] };
    }
    if (name === "get_console_output") {
      const lines = consoleByStudio[String(args.studio_id)] ?? ["[Info] ok"];
      return { content: [{ type: "text", text: JSON.stringify({ lines }) }] };
    }
    if (name === "screen_capture") {
      return {
        content: [
          { type: "image", data: "c3R1YmpwZWdkYXRh", mimeType: "image/jpeg" },
          { type: "text", text: JSON.stringify({ capture_id: args.capture_id ?? null, studio_id: args.studio_id ?? null }) },
        ],
      };
    }
    if (name === "get_studio_state") {
      return { content: [{ type: "text", text: JSON.stringify({ studio_id: args.studio_id ?? null, mode: "Play" }) }] };
    }
    return { content: [{ type: "text", text: "fake ok" }] };
  };
}

function multiFor(executor: ToolExecutor, gate: ApprovalGate): MultiPlaytestController {
  const controller = new PlaytestController({
    executor,
    gate,
    listStudioIds: () => STUDIOS,
  });
  return new MultiPlaytestController(controller);
}

test("multi: concurrent clients keep per-client evidence separate, verdict PASS", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor(
    {
      "studio-a": ["[Info] client A balance 90"],
      "studio-b": ["[Info] client B balance 90"],
    },
    calls,
  );
  const multi = multiFor(executor, new ApprovalGate({ mode: "full_auto" }));

  const started = await multi.startAll([
    { clientId: "host", studioId: "studio-a" },
    { clientId: "guest", studioId: "studio-b" },
  ]);
  assert.equal(started.ok, true);
  const run = started.run;
  if (!run) throw new Error("expected run");
  assert.equal(run.clients.length, 2);
  assert.equal(run.clients[0]?.status, "running");
  assert.equal(run.clients[1]?.status, "running");
  assert.notEqual(run.clients[0]?.sessionId, run.clients[1]?.sessionId);

  const captured = await multi.captureAll(run.id);
  assert.equal(captured.ok, true);
  const host = run.clients[0] as (typeof run.clients)[number];
  const guest = run.clients[1] as (typeof run.clients)[number];
  assert.equal(host.evidence.length, 1);
  assert.equal(guest.evidence.length, 1);
  assert.ok(host.evidence[0]?.consoleLines.some((l) => l.includes("client A")), "host evidence carries A lines");
  assert.ok(guest.evidence[0]?.consoleLines.some((l) => l.includes("client B")), "guest evidence carries B lines");
  assert.ok(!host.evidence[0]?.consoleLines.some((l) => l.includes("client B")), "host evidence has no B lines");
  assert.equal(host.evidence[0]?.studioId, "studio-a");
  assert.equal(guest.evidence[0]?.studioId, "studio-b");

  const judged = multi.computeVerdict(run.id);
  assert.ok(!("diagnostic" in judged));
  if (!("diagnostic" in judged)) {
    assert.equal(judged.verdict, "PASS");
    assert.equal(judged.passed, 2);
    assert.equal(judged.failed, 0);
    assert.equal(judged.errored, 0);
    assert.match(judged.text, /Multi-client playtest verdict PASS/);
  }

  const stopped = await multi.stopAll(run.id);
  assert.equal(stopped.ok, true);
  assert.equal(run.status, "stopped");
  assert.equal(host.evidence.length, 1, "evidence retained after stop");
});

test("multi: one client failing evaluation yields FAIL and keeps the other evidence", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor(
    {
      "studio-a": ["[Info] client A ok"],
      "studio-b": ["[Error] client B exploded"],
    },
    calls,
  );
  const multi = multiFor(executor, new ApprovalGate({ mode: "full_auto" }));
  const started = await multi.startAll([
    { clientId: "host", studioId: "studio-a" },
    { clientId: "guest", studioId: "studio-b" },
  ]);
  const run = started.run;
  if (!run) throw new Error("expected run");
  await multi.captureAll(run.id);
  const judged = multi.computeVerdict(run.id);
  assert.ok(!("diagnostic" in judged));
  if (!("diagnostic" in judged)) {
    assert.equal(judged.verdict, "FAIL");
    assert.equal(judged.passed, 1);
    assert.equal(judged.failed, 1);
    assert.equal(judged.errored, 0);
    assert.equal(judged.perClient[0]?.verdict, "pass");
    assert.equal(judged.perClient[1]?.verdict, "fail");
  }
  assert.equal(run.clients[0]?.evidence.length, 1, "passing client evidence kept");
  assert.equal(run.clients[1]?.evidence.length, 1, "failing client evidence kept");
  await multi.stopAll(run.id);
});

test("multi: one unknown studio target errors that client only, verdict ERROR", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor({ "studio-a": ["[Info] client A ok"] }, calls);
  const multi = multiFor(executor, new ApprovalGate({ mode: "full_auto" }));
  const started = await multi.startAll([
    { clientId: "host", studioId: "studio-a" },
    { clientId: "ghost", studioId: "studio-nope" },
  ]);
  const run = started.run;
  if (!run) throw new Error("expected run");
  assert.equal(started.ok, true, "at least one client running");
  assert.equal(run.clients[0]?.status, "running");
  assert.equal(run.clients[1]?.status, "failed");
  assert.equal(run.clients[1]?.diagnostics[0]?.code, "UNKNOWN_STUDIO_ID");
  assert.ok(!calls.some((c) => c.includes("studio-nope")), "no executor call for unknown studio");

  await multi.captureAll(run.id);
  assert.equal(run.clients[0]?.evidence.length, 1, "healthy client evidence survives peer failure");
  const judged = multi.computeVerdict(run.id);
  assert.ok(!("diagnostic" in judged));
  if (!("diagnostic" in judged)) {
    assert.equal(judged.verdict, "ERROR");
    assert.equal(judged.errored, 1);
    assert.equal(judged.passed, 1);
  }
  await multi.stopAll(run.id);
});

test("multi: duplicate studio target is refused before any start call", async () => {
  const calls: string[] = [];
  const multi = multiFor(fakeExecutor({}, calls), new ApprovalGate({ mode: "full_auto" }));
  const started = await multi.startAll([
    { clientId: "host", studioId: "studio-a" },
    { clientId: "guest", studioId: "studio-a" },
  ]);
  assert.equal(started.ok, false);
  assert.equal(started.diagnostic?.code, "MULTI_CLIENT_DUPLICATE_STUDIO");
  assert.equal(started.run, undefined);
  assert.deepEqual(calls, []);
});

test("multi: verdict before capture is ERROR per client (harness, not game)", async () => {
  const calls: string[] = [];
  const multi = multiFor(fakeExecutor({}, calls), new ApprovalGate({ mode: "full_auto" }));
  const started = await multi.startAll([{ clientId: "host", studioId: "studio-a" }]);
  const run = started.run;
  if (!run) throw new Error("expected run");
  const judged = multi.computeVerdict(run.id);
  assert.ok(!("diagnostic" in judged));
  if (!("diagnostic" in judged)) {
    assert.equal(judged.verdict, "ERROR");
    assert.equal(judged.errored, 1);
    assert.equal(judged.perClient[0]?.actual, "no evidence captured for this client");
  }
  await multi.stopAll(run.id);
});

test("http: multi start/evidence/verdict/stop + profiling fallback + liveops gating", async () => {
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [STUB_SERVER],
    env: { ...process.env },
    requestTimeoutMs: 3000,
  });
  const http = await startBrokerHttpServer(broker, { gate: new ApprovalGate({ mode: "full_auto" }) });
  try {
    await broker.start();
    await broker.refreshSessions();

    const startRes = await fetch(`${http.url}/playtest/multi/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clients: [
          { clientId: "host", studioId: "stub-studio-a" },
          { clientId: "guest", studioId: "stub-studio-b" },
        ],
      }),
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { ok: boolean; run: { id: string; clients: { clientId: string; status: string }[] } };
    assert.equal(startBody.ok, true);
    const runId = startBody.run.id;
    assert.equal(startBody.run.clients.length, 2);

    const statusBody = await (await fetch(`${http.url}/playtest/multi/status?runId=${runId}`)).json() as { run: { id: string } };
    assert.equal(statusBody.run.id, runId);

    const evRes = await fetch(`${http.url}/playtest/multi/evidence`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId }),
    });
    assert.equal(evRes.status, 200);
    const evBody = (await evRes.json()) as { run: { clients: { evidence: unknown[] }[] } };
    assert.equal(evBody.run.clients[0]?.evidence.length, 1);
    assert.equal(evBody.run.clients[1]?.evidence.length, 1);

    const verdictRes = await fetch(`${http.url}/playtest/multi/verdict`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId }),
    });
    assert.equal(verdictRes.status, 200);
    const verdictBody = (await verdictRes.json()) as { verdict: { verdict: string; passed: number } };
    assert.equal(verdictBody.verdict.verdict, "PASS");
    assert.equal(verdictBody.verdict.passed, 2);

    const stopRes = await fetch(`${http.url}/playtest/multi/stop`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId }),
    });
    assert.equal(stopRes.status, 200);

    // Profiling: stub advertises no profiling tool -> unsupported + fallback.
    const profRes = await fetch(`${http.url}/profiling/pass`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: "stub-studio-a" }),
    });
    assert.equal(profRes.status, 200);
    const profBody = (await profRes.json()) as { report: { supported: boolean; source: string; diagnostics: { code: string }[] } };
    assert.equal(profBody.report.supported, false);
    assert.equal(profBody.report.source, "read-class-fallback");
    assert.ok(profBody.report.diagnostics.some((d) => d.code === "PROFILING_UNSUPPORTED"));

    // Liveops: unknown operation -> 400 before any tool call.
    const badOp = await fetch(`${http.url}/liveops/query`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operation: "guess_my_metrics" }),
    });
    assert.equal(badOp.status, 400);
  } finally {
    await http.close();
    await broker.stop();
  }
});
