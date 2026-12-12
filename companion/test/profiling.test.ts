import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { PlaytestController } from "../src/playtest";
import { ProfilingController, parseHotspots } from "../src/profiling";
import { classifyTool } from "../src/toolClassification";
import type { ToolExecutor } from "../src/chatTurn";

/**
 * Headless #9 profiling tests against fake executors: advertised-tool
 * hotspot report shape, unsupported-helper fallback, write-gating of
 * candidate tools, and session attachment. Live helper schemas are
 * unobserved (see src/profiling/report.ts guesses) — fakes only ever
 * prove the companion-side shape and gating.
 */

type Handler = (args: { [key: string]: unknown }) => unknown;

function fakeExecutor(handlers: { [key: string]: Handler }, calls: string[]): ToolExecutor {
  return async (name, args) => {
    calls.push(name);
    const handler = handlers[name];
    if (!handler) throw new Error(`unexpected tool ${name}`);
    return handler(args);
  };
}

function textResult(payload: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

test("profiling: candidate tool names are write-class (unknown default intact)", () => {
  for (const name of ["get_microprofile_capture", "get_profile_capture", "microprofile_capture", "get_script_profile"]) {
    assert.equal(classifyTool(name), "write", name);
  }
  assert.equal(classifyTool("some_future_tool"), "write");
  assert.equal(classifyTool("get_studio_state"), "read");
  assert.equal(classifyTool("get_console_output"), "read");
});

test("parseHotspots: reads nested structured shapes and sorts by ms desc", () => {
  const hotspots = parseHotspots({
    structuredContent: {
      hotspots: [
        { label: "Scripts", selfMs: 4 },
        { name: "Physics", exclusiveMs: 12.5, inclusiveMs: 30, count: 3 },
      ],
    },
  });
  assert.equal(hotspots.length, 2);
  assert.equal(hotspots[0]?.name, "Physics");
  assert.equal(hotspots[0]?.inclusiveMs, 30);
  assert.equal(hotspots[1]?.name, "Scripts");
  assert.deepEqual(parseHotspots({ content: [{ type: "text", text: "stub ok" }] }), []);
});

test("profiling: advertised candidate returns hotspots, report attaches to session", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor(
    {
      start_stop_play: () => textResult({ playing: true }),
      get_microprofile_capture: () => textResult({
        hotspots: [
          { name: "Scripts", selfMs: 4 },
          { name: "Physics", exclusiveMs: 12.5, inclusiveMs: 30, count: 3 },
        ],
      }),
      get_studio_state: () => textResult({ mode: "Play" }),
      get_console_output: () => textResult({ lines: ["[Info] frame time 16ms"] }),
      screen_capture: () => textResult({ capture_id: "x" }),
    },
    calls,
  );
  const gate = new ApprovalGate({ mode: "full_auto" });
  const playtest = new PlaytestController({ executor, gate, listStudioIds: () => ["studio-a"] });
  const profiling = new ProfilingController({
    executor,
    gate,
    playtest,
    listToolNames: async () => ["get_microprofile_capture", "get_studio_state", "get_console_output"],
  });

  const started = await playtest.start({ studioId: "studio-a" });
  assert.equal(started.ok, true);
  const sessionId = started.session?.id as string;

  const pass = await profiling.runPass({ studioId: "studio-a", sessionId });
  assert.equal(pass.ok, true);
  assert.equal(pass.report.supported, true);
  assert.equal(pass.report.source, "helper-tool");
  assert.equal(pass.report.toolUsed, "get_microprofile_capture");
  assert.equal(pass.report.hotspots.length, 2);
  assert.equal(pass.report.hotspots[0]?.name, "Physics");
  assert.equal(pass.report.summary.topHotspot, "Physics");
  assert.equal(pass.report.summary.topMs, 12.5);
  assert.equal(pass.report.summary.totalMs, 16.5);
  assert.match(pass.report.text, /Profiling report/);
  assert.match(pass.report.text, /Physics/);

  const session = playtest.getSession(sessionId);
  assert.equal(session?.profilingReports?.length, 1);
  assert.equal(session?.profilingReports?.[0]?.id, pass.report.id);
  assert.equal(profiling.listReports(sessionId).length, 1);
});

test("profiling: no advertised candidate -> unsupported diagnostic + read-class fallback", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor(
    {
      get_studio_state: () => textResult({ mode: "Play", studio_id: "studio-a" }),
      get_console_output: () => textResult({ lines: ["[Info] boot", "[Info] frame time 16ms in Physics", "[Info] fps 60"] }),
    },
    calls,
  );
  const profiling = new ProfilingController({
    executor,
    gate: new ApprovalGate({ mode: "read_only" }),
    listToolNames: async () => ["get_studio_state", "get_console_output"],
  });
  const pass = await profiling.runPass({ studioId: "studio-a" });
  assert.equal(pass.ok, true, "fallback evidence produced a report");
  assert.equal(pass.report.supported, false);
  assert.equal(pass.report.source, "read-class-fallback");
  assert.ok(pass.report.diagnostics.some((d) => d.code === "PROFILING_UNSUPPORTED"));
  assert.ok(pass.report.summary.profileLines.some((l) => l.includes("frame time")));
  assert.deepEqual(calls, ["get_studio_state", "get_console_output"]);
});

test("profiling: advertised candidate is write-gated in read_only, fallback still runs", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor(
    {
      get_microprofile_capture: () => textResult({ hotspots: [{ name: "Physics", exclusiveMs: 9 }] }),
      get_studio_state: () => textResult({ mode: "Play" }),
      get_console_output: () => textResult({ lines: ["[Info] frame spike"] }),
    },
    calls,
  );
  const profiling = new ProfilingController({
    executor,
    gate: new ApprovalGate({ mode: "read_only" }),
    listToolNames: async () => ["get_microprofile_capture"],
  });
  const pass = await profiling.runPass({ studioId: "studio-a" });
  assert.equal(pass.report.supported, false);
  assert.equal(pass.report.source, "read-class-fallback");
  assert.ok(pass.report.diagnostics.some((d) => d.code === "TOOL_WRITE_DENIED_READ_ONLY"));
  assert.ok(!calls.includes("get_microprofile_capture"), "executor never called for denied candidate");
});

test("profiling: candidate garbage + failing fallback reads -> source none, ok false", async () => {
  const calls: string[] = [];
  const executor = fakeExecutor(
    {
      get_microprofile_capture: () => textResult({ hello: "world" }),
      get_studio_state: () => { throw new Error("helper gone"); },
      get_console_output: () => { throw new Error("helper gone"); },
    },
    calls,
  );
  const profiling = new ProfilingController({
    executor,
    gate: new ApprovalGate({ mode: "full_auto" }),
    listToolNames: async () => ["get_microprofile_capture"],
  });
  const pass = await profiling.runPass({ studioId: "studio-a" });
  assert.equal(pass.ok, false);
  assert.equal(pass.report.supported, false);
  assert.equal(pass.report.source, "none");
  assert.ok(pass.report.diagnostics.some((d) => d.code === "PROFILING_FAILED"));
  assert.ok(pass.report.diagnostics.some((d) => d.code === "PROFILING_NO_HOTSPOTS"));
});
