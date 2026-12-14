import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate, DEFAULT_APPROVAL_TIMEOUT_MS } from "../src/approvals";
import { BlenderSidecar, type BlenderSidecarLike } from "../src/blender/sidecar";
import { resolveBlenderConfig, DEFAULT_BLENDER_TIMEOUT_MS } from "../src/blender/config";
import { BrokerNotReadyError, StudioMcpBroker } from "../src/broker";
import {
  DEFAULT_BODY_TIMEOUT_MS,
  HTTP_CLOSE_TIMEOUT_MS,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  startBrokerHttpServer,
} from "../src/httpServer";
import type { McpClientLike } from "../src/mcpClient";
import {
  DEFAULT_OPENAI_TIMEOUT_MS,
  DEFAULT_SPAWN_CLI_TIMEOUT_MS,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  type CliRunner,
} from "../src/providers";

/**
 * Wave 1 BF-DS regressions (DS-1, DS-2, DS-3, DS-5, DS-6, DS-7; DS-4
 * deferred — cancellation design untouched).
 *
 * DS-1 has no unit test: the workflow YAML was validated with a YAML
 * parser (js-yaml) during this wave and is recorded in .wave/bf-DS.md.
 * DS-6 is script-level: --test-timeout is verified by the npm test run
 * itself (Node 24), asserted here only as a package.json contract.
 * The Electron quit leg is GUI-UNVERIFIED (source contract only).
 *
 * Real-timer exception: the behavior under test is literally wall-clock
 * deadlines, so fake time cannot substitute; every wait below is a
 * stubbed leg measured against a recorded bound plus slack.
 */

const SLACK_MS = 2000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function injectClient(broker: StudioMcpBroker, client: McpClientLike): void {
  const internals = broker as unknown as {
    client: McpClientLike | null;
    stateValue: string;
  };
  internals.client = client;
  internals.stateValue = "ready";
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

// ---------- DS-2: bounded broker stop / HTTP close ----------

test("DS-2: broker.stop() resolves within the bound when client.close() wedges", async () => {
  const boundMs = 300;
  const broker = new StudioMcpBroker({
    command: process.execPath,
    requestTimeoutMs: boundMs,
  });
  injectClient(
    broker,
    fakeClient({
      close: () => new Promise<void>(() => undefined),
    }),
  );
  const started = Date.now();
  await broker.stop();
  const elapsed = Date.now() - started;
  assert.ok(elapsed <= boundMs + SLACK_MS, `stop took ${elapsed}ms, bound ${boundMs}ms`);
  assert.equal(broker.state, "stopped");
});

test("DS-2/DS-5: HTTP handle close bounds a wedged blender.close(); server timeouts are explicit", async () => {
  const broker = new StudioMcpBroker({ command: process.execPath });
  const wedgedBlender = {
    health: async () => {
      throw new Error("unused");
    },
    generate: async () => {
      throw new Error("unused");
    },
    exportModel: async () => {
      throw new Error("unused");
    },
    close: () => new Promise<void>(() => undefined),
  } as unknown as BlenderSidecarLike;
  const handle = await startBrokerHttpServer(broker, { blender: wedgedBlender });
  try {
    assert.equal(handle.server.headersTimeout, HTTP_HEADERS_TIMEOUT_MS);
    assert.equal(handle.server.requestTimeout, HTTP_REQUEST_TIMEOUT_MS);
    const started = Date.now();
    await handle.close();
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed <= HTTP_CLOSE_TIMEOUT_MS + SLACK_MS,
      `http close took ${elapsed}ms, bound ${HTTP_CLOSE_TIMEOUT_MS}ms`,
    );
  } finally {
    // handle.close() already ran; a second close must also settle.
    await handle.close().catch(() => undefined);
  }
});

// ---------- DS-3: composed outer deadlines ----------

test("DS-3: broker refreshAll() bounds sessions+tools to one timeout budget (coded timeout preserved)", async () => {
  const budgetMs = 400;
  const broker = new StudioMcpBroker({
    command: process.execPath,
    requestTimeoutMs: budgetMs,
  });
  injectClient(
    broker,
    fakeClient({
      // First leg consumes ~150ms of the 400ms budget, then succeeds.
      callTool: async () => {
        await delay(150);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify([{ studio_id: "alpha", name: "Alpha" }]),
            },
          ],
        };
      },
      // Second leg would take far past the remaining budget.
      listTools: async () => {
        await delay(3000);
        return [{ name: "late_tool" }];
      },
    }),
  );
  const started = Date.now();
  await assert.rejects(broker.refreshAll(), (error: unknown) => {
    assert.ok(error instanceof BrokerNotReadyError, String(error));
    assert.equal(error.diagnostic.code, "HELPER_NOT_RESPONDING");
    assert.match(error.diagnostic.message, /timed out/i);
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2 * budgetMs, `composed refresh took ${elapsed}ms, budget ${budgetMs}ms`);
  assert.ok(elapsed <= budgetMs + SLACK_MS, `composed refresh took ${elapsed}ms`);
  // First leg landed before the outer deadline expiry.
  assert.deepEqual(
    broker.registry.list().map((s) => s.studioId),
    ["alpha"],
  );
  await broker.stop();
});

test("DS-3: Blender handshake+listTools share one timeoutMs budget", async () => {
  const budgetMs = 400;
  const sidecar = new BlenderSidecar({
    env: {
      ...process.env,
      MADBLOX_BLENDER_MCP_CMD: "fake-blender-stub",
      MADBLOX_BLENDER_MCP_VERSION: "0.0.1-fake",
      MADBLOX_BLENDER_TIMEOUT_MS: String(budgetMs),
    },
    connect: async () => {
      await delay(150);
      return fakeClient({
        listTools: async () => {
          await delay(3000);
          return [];
        },
      });
    },
  });
  const started = Date.now();
  const health = await sidecar.health();
  const elapsed = Date.now() - started;
  assert.equal(health.ok, false);
  assert.equal(health.state, "unhealthy");
  assert.ok(
    health.diagnostics.some((d) => d.code === "BLENDER_SIDECAR_NOT_RESPONDING"),
    JSON.stringify(health.diagnostics),
  );
  assert.ok(elapsed < 2 * budgetMs, `blender connect took ${elapsed}ms, budget ${budgetMs}ms`);
  assert.ok(elapsed <= budgetMs + SLACK_MS, `blender connect took ${elapsed}ms`);
});

// ---------- DS-5: slow-drip body deadline ----------

test("DS-5: slow-drip request body is aborted at the body deadline with INVALID_REQUEST 400", async () => {
  const bodyTimeoutMs = 300;
  const broker = new StudioMcpBroker({ command: process.execPath });
  const handle = await startBrokerHttpServer(broker, { bodyTimeoutMs });
  try {
    const started = Date.now();
    const outcome = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: handle.port,
          path: "/sessions/select",
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      // Partial body, then silence: a slow drip with no further chunks.
      req.write('{"studioId":');
      // Keep the socket open well past the deadline; the server must
      // answer on its own. (No timer sleep assertion — the deadline
      // is what ends this.)
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < bodyTimeoutMs + SLACK_MS, `slow-drip took ${elapsed}ms, deadline ${bodyTimeoutMs}ms`);
    assert.equal(DEFAULT_BODY_TIMEOUT_MS, 5000);
    assert.equal(outcome.status, 400, outcome.body);
    const parsed = JSON.parse(outcome.body) as {
      error?: { code?: string; message?: string };
    };
    assert.equal(parsed.error?.code, "INVALID_REQUEST");
    assert.match(parsed.error?.message ?? "", /timed out/i);
  } finally {
    await handle.close();
    await broker.stop();
  }
});

// ---------- DS-7: timeoutMs validation ----------

test("DS-7: ApprovalGate invalid timeoutMs falls back to default with a diagnostic", async () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const gate = new ApprovalGate({ timeoutMs: bad });
    assert.equal(gate.timeoutDiagnostic?.code, "APPROVAL_TIMEOUT_INVALID", String(bad));
    assert.match(gate.timeoutDiagnostic?.message ?? "", /falling back/);
  }
  const valid = new ApprovalGate({ timeoutMs: 1234 });
  assert.equal(valid.timeoutDiagnostic, null);

  let seenTimeoutMs: number | undefined;
  const gate = new ApprovalGate({
    mode: "approve_edits",
    timeoutMs: 0,
    approve: async (request) => {
      seenTimeoutMs = request.timeoutMs;
      return true;
    },
  });
  const decision = await gate.decide("multi_edit", {});
  assert.equal(decision.allowed, true);
  assert.equal(seenTimeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS);
});

test("DS-7: provider invalid timeoutMs falls back to defaults with diagnostics", async () => {
  let runnerTimeoutMs: number | undefined;
  const runner: CliRunner = async (_command, _args, _stdin, timeoutMs) => {
    runnerTimeoutMs = timeoutMs;
    return { exitCode: 0, stdout: "codex 1.0\n", stderr: "" };
  };
  const cli = new SpawnCliProvider({ kind: "codex", timeoutMs: Number.NaN, runner });
  assert.equal(cli.timeoutDiagnostic?.code, "PROVIDER_TIMEOUT_INVALID");
  const probe = await cli.probe();
  assert.equal(probe.ok, true);
  // Probe caps at 15000; with the old NaN passthrough this would be NaN.
  assert.equal(runnerTimeoutMs, Math.min(DEFAULT_SPAWN_CLI_TIMEOUT_MS, 15000));

  const openAi = new OpenAiCompatibleProvider({
    baseUrl: "http://127.0.0.1:11434/v1",
    timeoutMs: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: "fake-model" }] }),
    }),
  });
  assert.equal(openAi.timeoutDiagnostic?.code, "PROVIDER_TIMEOUT_INVALID");
  const openAiProbe = await openAi.probe();
  assert.equal(openAiProbe.ok, true);
  assert.ok(DEFAULT_OPENAI_TIMEOUT_MS > 0);
});

test("DS-7: Blender timeout env invalid values are loud, not silent", () => {
  for (const raw of ["abc", "0", "-5"]) {
    const config = resolveBlenderConfig({
      MADBLOX_BLENDER_MCP_CMD: "fake-blender-stub",
      MADBLOX_BLENDER_MCP_VERSION: "1.2.3",
      MADBLOX_BLENDER_TIMEOUT_MS: raw,
    } as NodeJS.ProcessEnv);
    assert.equal(config.timeoutMs, DEFAULT_BLENDER_TIMEOUT_MS, raw);
    assert.ok(
      config.diagnostics.some((d) => d.code === "BLENDER_TIMEOUT_INVALID"),
      `${raw}: ${JSON.stringify(config.diagnostics)}`,
    );
  }
  const unset = resolveBlenderConfig({
    MADBLOX_BLENDER_MCP_CMD: "fake-blender-stub",
    MADBLOX_BLENDER_MCP_VERSION: "1.2.3",
  } as NodeJS.ProcessEnv);
  assert.equal(unset.timeoutMs, DEFAULT_BLENDER_TIMEOUT_MS);
  assert.ok(!unset.diagnostics.some((d) => d.code === "BLENDER_TIMEOUT_INVALID"));
});

// ---------- DS-2 quit leg + DS-6 script contract (source-level) ----------

test("DS-2: main.ts before-quit holds quit under a bound and proceeds on expiry (GUI-UNVERIFIED)", () => {
  const source = readFileSync(join(__dirname, "../../src/main.ts"), "utf8");
  assert.match(source, /app\.on\("before-quit"/);
  assert.match(source, /event\.preventDefault\(\)/);
  assert.match(source, /quitCleanupDone/);
  assert.match(source, /DEFAULT_TIMEOUT_MS/);
  assert.match(source, /quitting anyway/);
  assert.match(source, /app\.quit\(\)/);
});

test("DS-2: SdkMcpClient.close() bounds both legs (source contract; cancellation is DS-4, deferred)", () => {
  const source = readFileSync(join(__dirname, "../../src/mcpClient.ts"), "utf8");
  assert.match(source, /withTimeout\(this\.client\.close\(\), this\.requestTimeoutMs/);
  assert.match(source, /withTimeout\(this\.transport\.close\(\), this\.requestTimeoutMs/);
});

test("DS-6: package.json test script carries --test-timeout (verified by the npm test run)", () => {
  const pkg = JSON.parse(
    readFileSync(join(__dirname, "../../package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  assert.match(pkg.scripts?.test ?? "", /--test-timeout=60000/);
});
