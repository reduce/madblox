import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import type { ToolExecutor } from "../src/chatTurn";
import {
  MultiPlaytestController,
  PlaytestController,
  evaluateEvidenceHeuristic,
  evidenceToContextText,
  type PlaytestEvidence,
} from "../src/playtest";

/**
 * Wave 3 BF-ES legs: failed halves named in evidence text (ES-1/ES-2),
 * never-ran multi run status (ES-3). Empty success keeps its wording.
 */
type AnyRecord = { [key: string]: unknown };
const STUDIO_A = "studio-a";

function ev(fields: AnyRecord): PlaytestEvidence {
  return {
    sessionId: "playtest-1",
    studioId: STUDIO_A,
    capturedAt: "2026-01-01T00:00:00.000Z",
    captureId: "ScreenCapture_1",
    consoleLines: ["[Info] balance decreased by 10"],
    consoleResult: undefined,
    screenshotResult: undefined,
    screenshotSummary: '{"capture_id":"ScreenCapture_1"}',
    text: "",
    consoleOk: true,
    screenshotOk: true,
    ...fields,
  } as PlaytestEvidence;
}

test("ES-1: consoleOk false names missing console half, never success-empty wording", () => {
  const text = evidenceToContextText(ev({ consoleLines: [], consoleOk: false }));
  assert.match(text, /- Console evidence is missing for this capture/);
  assert.doesNotMatch(text, /no console lines captured/);
  assert.match(text, /Screenshot \(capture_id ScreenCapture_1\):/, "screenshot half retained");
});

test("ES-1: console-failed lines do not render as captured console output", () => {
  const text = evidenceToContextText(ev({ consoleLines: ["[Info] washed line"], consoleOk: false }));
  assert.match(text, /Console evidence is missing/);
  assert.doesNotMatch(text, /washed line/);
});

test("ES-1 control: genuine zero-line success keeps success-empty wording", () => {
  const text = evidenceToContextText(ev({ consoleLines: [], consoleOk: true }));
  assert.match(text, /- \(no console lines captured\)/);
  assert.doesNotMatch(text, /Console evidence is missing/);
});

test("ES-2: screenshotOk false names missing screenshot half, drops garbage summary", () => {
  const text = evidenceToContextText(ev({ screenshotOk: false, screenshotSummary: '{"garbage":true}' }));
  assert.match(text, /Screenshot evidence is missing\/unusable for this capture \(capture_id ScreenCapture_1\)/);
  assert.doesNotMatch(text, /Screenshot \(capture_id/);
  assert.doesNotMatch(text, /garbage/);
  assert.match(text, /balance decreased by 10/, "console half retained");
});

test("ES-1+ES-2: both halves failed, both named distinctly", () => {
  const text = evidenceToContextText(ev({ consoleLines: [], consoleOk: false, screenshotOk: false, screenshotSummary: "(screenshot missing)" }));
  assert.match(text, /Console evidence is missing for this capture/);
  assert.match(text, /Screenshot evidence is missing\/unusable/);
  assert.doesNotMatch(text, /no console lines captured/);
});
test("ES-1 heuristic: consoleOk false never passes, distinct from zero-line control", () => {
  const failed = evaluateEvidenceHeuristic(ev({ consoleLines: [], consoleOk: false }));
  assert.equal(failed.pass, false);
  assert.match(failed.actual ?? "", /console evidence missing/i);
  assert.doesNotMatch(failed.actual ?? "", /no console lines captured to evaluate/);
  const washed = evaluateEvidenceHeuristic(ev({ consoleLines: ["[Info] clean"], consoleOk: false }));
  assert.equal(washed.pass, false, "washed lines never count as pass evidence");
  const zero = evaluateEvidenceHeuristic(ev({ consoleLines: [], consoleOk: true }));
  assert.deepEqual(zero, { pass: false, actual: "no console lines captured to evaluate" });
});

function fakeExecutor(shotImpl?: () => unknown): ToolExecutor {
  return async (name, args) => {
    const rec = args as AnyRecord;
    if (name === "start_stop_play") return { content: [{ type: "text", text: JSON.stringify({ playing: rec.is_start === true }) }] };
    if (name === "get_console_output") return { content: [{ type: "text", text: JSON.stringify({ lines: ["[Info] balance decreased by 10", "[Info] ok"] }) }] };
    if (name === "screen_capture") {
      if (shotImpl) return shotImpl();
      return { content: [{ type: "image", data: "c3R1YmpwZWdkYXRh", mimeType: "image/jpeg" }, { type: "text", text: JSON.stringify({ capture_id: rec.capture_id ?? null }) }] };
    }
    return { content: [{ type: "text", text: "fake ok" }] };
  };
}

function denyingGate(denyTool: string): ApprovalGate {
  const gate = new ApprovalGate({ mode: "full_auto" });
  const original = gate.run.bind(gate);
  (gate as unknown as AnyRecord).run = async (...callArgs: unknown[]) => {
    const toolName = callArgs[0] as string;
    if (toolName === denyTool) {
      return { allowed: false, decision: { allowed: false, mode: "read_only", toolName, toolClass: "read", diagnostic: { code: "ES_GATE_DENIED", severity: "error", message: toolName + " denied by gate", hint: "Allow the read and retry." } } };
    }
    return original(callArgs[0] as string, callArgs[1] as AnyRecord, callArgs[2] as never);
  };
  return gate;
}

async function captureWithGate(denyTool: string, shotImpl?: () => unknown) {
  const gate = denyingGate(denyTool);
  const controller = new PlaytestController({ executor: fakeExecutor(shotImpl), gate, listStudioIds: () => [STUDIO_A] });
  const started = await controller.start({ studioId: STUDIO_A });
  assert.equal(started.ok, true, "session starts");
  const captured = await controller.captureEvidence(started.session?.id as string);
  return captured;
}

test("ES-1 integration: gate-denied console half is named missing in filed evidence text", async () => {
  const captured = await captureWithGate("get_console_output");
  assert.equal(captured.ok, true, "screenshot half still files");
  assert.equal(captured.evidence?.consoleOk, false);
  assert.match(captured.evidence?.text ?? "", /Console evidence is missing for this capture/);
  assert.doesNotMatch(captured.evidence?.text ?? "", /no console lines captured/);
  assert.match(captured.evidence?.text ?? "", /Screenshot \(capture_id/);
});

test("ES-2 integration: gate-denied screenshot half is named missing/unusable in filed text", async () => {
  const captured = await captureWithGate("screen_capture");
  assert.equal(captured.ok, true, "console half still files");
  assert.equal(captured.evidence?.screenshotOk, false);
  assert.match(captured.evidence?.text ?? "", /Screenshot evidence is missing\/unusable/);
  assert.doesNotMatch(captured.evidence?.text ?? "", /Screenshot \(capture_id/);
  assert.match(captured.evidence?.text ?? "", /balance decreased by 10/, "console half retained");
});

test("ES-2 integration: malformed screenshot garbage never reads as a valid Screenshot line", async () => {
  const gate = new ApprovalGate({ mode: "full_auto" });
  const controller = new PlaytestController({ executor: fakeExecutor(() => ({ garbage: true })), gate, listStudioIds: () => [STUDIO_A] });
  const started = await controller.start({ studioId: STUDIO_A });
  const captured = await controller.captureEvidence(started.session?.id as string);
  assert.equal(captured.evidence?.screenshotOk, false);
  const text = captured.evidence?.text ?? "";
  assert.match(text, /Screenshot evidence is missing\/unusable/);
  assert.doesNotMatch(text, /Screenshot \(capture_id/);
  assert.doesNotMatch(text, /garbage/);
});

test("ES-3: multi startAll where every client failed to start reports failed, never stopped", async () => {
  const controller = new PlaytestController({ executor: fakeExecutor(), gate: new ApprovalGate({ mode: "full_auto" }), listStudioIds: () => [STUDIO_A] });
  const multi = new MultiPlaytestController(controller);
  const res = await multi.startAll([
    { clientId: "host", studioId: "studio-nope-1" },
    { clientId: "guest", studioId: "studio-nope-2" },
  ]);
  assert.equal(res.ok, false);
  const run = res.run;
  assert.ok(run, "run registered");
  assert.equal(run.status, "failed", "never-ran run is failed, not stopped");
  assert.ok(run.clients.every((c) => c.status === "failed"), "every client failed");
  assert.ok(run.clients.every((c) => c.diagnostics[0]?.code === "UNKNOWN_STUDIO_ID"), "per-client start errors named");
  assert.ok(run.diagnostics.some((d) => d.code === "UNKNOWN_STUDIO_ID"), "run diagnostics carry per-client start errors");
});

test("ES-3: throwing all-failed multi stub also reports failed with named causes", async () => {
  const stub = {
    async start(input: AnyRecord) { throw new Error("start down for " + String(input.studioId)); },
    async stop() { return { ok: true }; },
  } as unknown as PlaytestController;
  const multi = new MultiPlaytestController(stub);
  const res = await multi.startAll([
    { clientId: "host", studioId: STUDIO_A },
    { clientId: "guest", studioId: "studio-b" },
  ]);
  assert.equal(res.ok, false);
  assert.equal(res.run?.status, "failed");
  assert.match(res.diagnostic?.message ?? "", /host/);
  assert.match(res.diagnostic?.message ?? "", /start down/);
});

test("ES-3 control: partial start stays running; normally stopped run stays stopped", async () => {
  const controller = new PlaytestController({ executor: fakeExecutor(), gate: new ApprovalGate({ mode: "full_auto" }), listStudioIds: () => [STUDIO_A] });
  const multi = new MultiPlaytestController(controller);
  const res = await multi.startAll([
    { clientId: "host", studioId: STUDIO_A },
    { clientId: "guest", studioId: "studio-nope" },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.run?.status, "running", "some running is unchanged");
  await multi.stopAll(res.run?.id as string);
  assert.equal(res.run?.status, "stopped", "normally stopped run stays stopped");
});
