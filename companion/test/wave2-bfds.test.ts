import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { BlenderSidecar } from "../src/blender/sidecar";
import {
  DEFAULT_BLENDER_TIMEOUT_MS,
  MAX_BLENDER_TIMEOUT_MS,
  resolveBlenderConfig,
  type BlenderSidecarConfig,
} from "../src/blender/config";
import type { McpClientLike } from "../src/mcpClient";
import {
  DEFAULT_OPENAI_TIMEOUT_MS,
  DEFAULT_SPAWN_CLI_TIMEOUT_MS,
  MAX_PROVIDER_TIMEOUT_MS,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  type CliRunner,
} from "../src/providers";

/**
 * Wave 2 BF-DS regressions:
 * DS-1 timeout 2^31-1 caps (provider + Blender env/config paths),
 * DS-3 Blender generate/export one outer deadline with inner remainder,
 * DS-4 approval deadline measured from enqueue.
 * DS-2 is harness/CI only (wave2-gui.test.ts bounds + workflow xvfb),
 * recorded in .wave/bf-DS.md; no test leg here.
 *
 * Real-timer exception: deadlines are wall-clock; stubbed legs are
 * measured against recorded bounds with slack (wave1-bfds pattern).
 */

const SLACK_MS = 2000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeClient(partial: Partial<McpClientLike>): McpClientLike {
  return {
    listTools: async () => [],
    callTool: async () => ({}),
    close: async () => undefined,
    stderrTail: () => "",
    ...partial,
  };
}

// ---------- DS-1: 2^31-1 cap on provider timeouts ----------

test("DS-1: provider timeoutMs cap accepts 2^31-1, falls back loud above it (incl NaN)", async () => {
  let runnerTimeoutMs: number | undefined;
  const runner: CliRunner = async (_command, _args, _stdin, timeoutMs) => {
    runnerTimeoutMs = timeoutMs;
    return { exitCode: 0, stdout: "codex 1.0\n", stderr: "" };
  };

  const atMax = new SpawnCliProvider({ kind: "codex", timeoutMs: MAX_PROVIDER_TIMEOUT_MS, runner });
  assert.equal(atMax.timeoutDiagnostic, null);
  assert.equal((await atMax.probe()).ok, true);
  // Probe caps legs at 15000, so a clamped-to-1ms passthrough cannot hide here.
  assert.equal(runnerTimeoutMs, 15000);

  for (const bad of [MAX_PROVIDER_TIMEOUT_MS + 1, 3000000000, Number.NaN, Number.POSITIVE_INFINITY]) {
    const cli = new SpawnCliProvider({ kind: "codex", timeoutMs: bad, runner });
    assert.equal(cli.timeoutDiagnostic?.code, "PROVIDER_TIMEOUT_INVALID", String(bad));
    assert.match(cli.timeoutDiagnostic?.message ?? "", /falling back/);
    assert.equal((await cli.probe()).ok, true, String(bad));
    assert.equal(runnerTimeoutMs, Math.min(DEFAULT_SPAWN_CLI_TIMEOUT_MS, 15000), String(bad));
  }

  const fetchOk = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: [{ id: "fake-model" }] }),
  });
  const openAiBad = new OpenAiCompatibleProvider({
    baseUrl: "http://127.0.0.1:11434/v1",
    timeoutMs: MAX_PROVIDER_TIMEOUT_MS + 1,
    fetchImpl: fetchOk,
  });
  assert.equal(openAiBad.timeoutDiagnostic?.code, "PROVIDER_TIMEOUT_INVALID");
  assert.equal((await openAiBad.probe()).ok, true);
  assert.ok(DEFAULT_OPENAI_TIMEOUT_MS > 0);

  const openAiMax = new OpenAiCompatibleProvider({
    baseUrl: "http://127.0.0.1:11434/v1",
    timeoutMs: MAX_PROVIDER_TIMEOUT_MS,
    fetchImpl: fetchOk,
  });
  assert.equal(openAiMax.timeoutDiagnostic, null);
});

// ---------- DS-1: 2^31-1 cap on Blender timeout (env + direct config) ----------

test("DS-1: Blender timeout env cap accepts 2^31-1, falls back loud above it (incl NaN)", () => {
  const base = {
    MADBLOX_BLENDER_MCP_CMD: "fake-blender-stub",
    MADBLOX_BLENDER_MCP_VERSION: "1.2.3",
  } as NodeJS.ProcessEnv;

  const atMax = resolveBlenderConfig({ ...base, MADBLOX_BLENDER_TIMEOUT_MS: String(MAX_BLENDER_TIMEOUT_MS) });
  assert.equal(atMax.timeoutMs, MAX_BLENDER_TIMEOUT_MS);
  assert.ok(!atMax.diagnostics.some((d) => d.code === "BLENDER_TIMEOUT_INVALID"));

  for (const raw of [String(MAX_BLENDER_TIMEOUT_MS + 1), "3000000000", "NaN", "Infinity"]) {
    const config = resolveBlenderConfig({ ...base, MADBLOX_BLENDER_TIMEOUT_MS: raw });
    assert.equal(config.timeoutMs, DEFAULT_BLENDER_TIMEOUT_MS, raw);
    assert.ok(
      config.diagnostics.some((d) => d.code === "BLENDER_TIMEOUT_INVALID"),
      `${raw}: ${JSON.stringify(config.diagnostics)}`,
    );
  }
});

test("DS-1: BlenderSidecar direct config timeoutMs is capped with a diagnostic", () => {
  const makeConfig = (timeoutMs: number): BlenderSidecarConfig => ({
    command: "fake-blender-stub",
    args: [],
    version: "1.2.3",
    releaseUrl: null,
    timeoutMs,
    generateTool: "generate_model",
    exportTool: "export_model",
    diagnostics: [],
  });
  const connect = async () => fakeClient({});

  for (const bad of [MAX_BLENDER_TIMEOUT_MS + 1, 3000000000, Number.NaN]) {
    const sidecar = new BlenderSidecar({ config: makeConfig(bad), connect });
    assert.equal(sidecar.config.timeoutMs, DEFAULT_BLENDER_TIMEOUT_MS, String(bad));
    assert.ok(
      sidecar.config.diagnostics.some((d) => d.code === "BLENDER_TIMEOUT_INVALID"),
      String(bad),
    );
  }
  const atMax = new BlenderSidecar({ config: makeConfig(MAX_BLENDER_TIMEOUT_MS), connect });
  assert.equal(atMax.config.timeoutMs, MAX_BLENDER_TIMEOUT_MS);
  assert.ok(!atMax.config.diagnostics.some((d) => d.code === "BLENDER_TIMEOUT_INVALID"));
});

// ---------- DS-3: Blender generate/export one outer deadline ----------

test("DS-3: Blender generate+export share one outer deadline; inner gets remainder; coded timeout", async () => {
  const budgetMs = 400;
  const seenInnerTimeouts: number[] = [];
  const client = fakeClient({
    listTools: async () => [{ name: "generate_model" }, { name: "export_model" }],
    callTool: async (_name: string, _args: Record<string, unknown>, options?: { timeoutMs?: number }) => {
      seenInnerTimeouts.push(options?.timeoutMs ?? -1);
      await delay(3000);
      return {};
    },
  });
  const sidecar = new BlenderSidecar({
    env: {
      ...process.env,
      MADBLOX_BLENDER_MCP_CMD: "fake-blender-stub",
      MADBLOX_BLENDER_MCP_VERSION: "0.0.1-fake",
      MADBLOX_BLENDER_TIMEOUT_MS: String(budgetMs),
    },
    connect: async () => {
      // First leg (handshake) consumes ~150ms of the one outer budget.
      await delay(150);
      return client;
    },
  });

  const started = Date.now();
  await assert.rejects(sidecar.generate({ prompt: "a cube" }), (error: unknown) => {
    assert.equal(error instanceof Error && "code" in error ? String(error.code) : undefined, "BLENDER_SIDECAR_TIMEOUT");
    assert.match(error instanceof Error ? error.message : String(error), /BLENDER_SIDECAR_TIMEOUT/);
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2 * budgetMs, `generate took ${elapsed}ms, budget ${budgetMs}ms`);
  assert.ok(elapsed <= budgetMs + SLACK_MS, `generate took ${elapsed}ms`);
  // Inner SDK timeout received only the remainder after the first leg.
  assert.equal(seenInnerTimeouts.length, 1);
  assert.ok(
    seenInnerTimeouts[0] > 0 && seenInnerTimeouts[0] <= budgetMs && seenInnerTimeouts[0] < budgetMs - 50,
    `inner remainder ${seenInnerTimeouts[0]} should be budget minus first-leg delay`,
  );

  const startedExport = Date.now();
  await assert.rejects(sidecar.exportModel("/tmp/model.glb", "glb"), (error: unknown) => {
    assert.equal(error instanceof Error && "code" in error ? String(error.code) : undefined, "BLENDER_SIDECAR_TIMEOUT");
    return true;
  });
  const exportElapsed = Date.now() - startedExport;
  assert.ok(exportElapsed < 2 * budgetMs, `export took ${exportElapsed}ms, budget ${budgetMs}ms`);
  assert.equal(seenInnerTimeouts.length, 2);
  assert.ok(seenInnerTimeouts[1] > 0 && seenInnerTimeouts[1] <= budgetMs);
});

// ---------- DS-4: approval deadline from enqueue ----------

test("DS-4: queued prompt gets only the remaining budget (deadline from enqueue)", async () => {
  const budgetMs = 400;
  const seenTimeouts: number[] = [];
  let calls = 0;
  const gate = new ApprovalGate({
    mode: "approve_edits",
    timeoutMs: budgetMs,
    approve: async (request) => {
      calls += 1;
      seenTimeouts.push(request.timeoutMs);
      // First prompt answers at ~250ms; second (from ~250ms) would need
      // another 300ms, past its enqueue+400ms deadline.
      await delay(calls === 1 ? 250 : 300);
      return true;
    },
  });
  const firstP = gate.decide("multi_edit", { path: "a" });
  const secondStarted = Date.now();
  const secondP = gate.decide("multi_edit", { path: "b" });
  const first = await firstP;
  assert.equal(first.allowed, true);
  const second = await secondP;
  const secondElapsed = Date.now() - secondStarted;
  assert.equal(second.allowed, false);
  assert.equal(second.diagnostic?.code, "TOOL_APPROVAL_TIMEOUT");
  assert.match(second.diagnostic?.message ?? "", /enqueue/);
  assert.equal(calls, 2);
  // Second prompt saw only the ~150ms remainder, not a fresh 400ms.
  assert.ok(
    seenTimeouts[1] > 0 && seenTimeouts[1] <= 250,
    `queued prompt timeoutMs ${seenTimeouts[1]} should be the remainder, not ${budgetMs}`,
  );
  assert.ok(secondElapsed < 600, `second decision took ${secondElapsed}ms from enqueue`);
});

test("DS-4: prompt expiring while queued is refused coded at its enqueue deadline", async () => {
  const budgetMs = 300;
  const seenTimeouts: number[] = [];
  let calls = 0;
  const gate = new ApprovalGate({
    mode: "approve_edits",
    timeoutMs: budgetMs,
    approve: async (request) => {
      calls += 1;
      seenTimeouts.push(request.timeoutMs);
      await delay(600);
      return true;
    },
  });
  const firstP = gate.decide("multi_edit", { path: "a" });
  const secondStarted = Date.now();
  const secondP = gate.decide("multi_edit", { path: "b" });
  const second = await secondP;
  const secondElapsed = Date.now() - secondStarted;
  assert.equal(second.allowed, false);
  assert.equal(second.diagnostic?.code, "TOOL_APPROVAL_TIMEOUT");
  assert.match(second.diagnostic?.message ?? "", /enqueue/);
  assert.ok(secondElapsed < 2 * budgetMs, `queued expiry took ${secondElapsed}ms`);
  // Either refused before the callback ran, or the callback ran with a
  // near-zero remainder — never with a fresh full budget.
  assert.ok(
    calls === 1 || (seenTimeouts[1] !== undefined && seenTimeouts[1] <= 50),
    `calls=${calls} seen=${JSON.stringify(seenTimeouts)}`,
  );
  const first = await firstP;
  assert.equal(first.diagnostic?.code, "TOOL_APPROVAL_TIMEOUT");
});

test("DS-4: main queue measures expiry from enqueue and fires the renderer expiry signal (main-level)", () => {
  const mainSrc = readFileSync(join(__dirname, "../../src/main.ts"), "utf8");
  assert.ok(mainSrc.includes("enqueuedAt: Date.now()"), "main stamps enqueue time");
  assert.ok(mainSrc.includes("enqueuedAt"), "main queue carries enqueue time");
  assert.ok(mainSrc.includes("deadline measured from ENQUEUE"), "main documents enqueue deadline");
  assert.ok(mainSrc.includes("chat:approval-expired"), "main fires expiry signal");
  const rendererSrc = readFileSync(join(__dirname, "../../renderer/app.js"), "utf8");
  assert.ok(rendererSrc.includes("onApprovalExpired"), "renderer expiry handler registered (ES-4 leg)");
  assert.ok(rendererSrc.includes("markApprovalExpired"), "renderer marks expired prompts");
});
