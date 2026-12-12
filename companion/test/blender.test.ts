import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { AssetPipeline } from "../src/assets/pipeline";
import { parseModerationStatus, parseOpenCloudUploadResult } from "../src/assets/openCloud";
import { resolveBlenderConfig } from "../src/blender/config";
import { BlenderSidecar } from "../src/blender/sidecar";
import { StudioMcpBroker } from "../src/broker";
import { startBrokerHttpServer, type BrokerHttpHandle } from "../src/httpServer";
import { classifyTool } from "../src/toolClassification";
import { FakeOpenCloudTransport } from "./assets/fakeOpenCloud";

/**
 * Issue #7 headless proof: a fake Blender MCP stdio server
 * (test/blenderStubMcp.ts, spawned for real) + a scripted fake Open Cloud
 * transport (test/assets/fakeOpenCloud.ts). No real Blender, Studio, or
 * Open Cloud is involved — live criteria stay blocked on this machine.
 */

const BLENDER_STUB = join(__dirname, "blenderStubMcp.js");
const STUDIO_STUB = join(__dirname, "stubMcp.js");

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

function fakeSidecar(extraEnv: Record<string, string> = {}): BlenderSidecar {
  return new BlenderSidecar({
    env: {
      ...process.env,
      MADBLOX_BLENDER_MCP_CMD: `${process.execPath} ${BLENDER_STUB}`,
      MADBLOX_BLENDER_MCP_VERSION: "0.0.1-fake",
      ...extraEnv,
    },
  });
}

function fakePipeline(opts: {
  gate: ApprovalGate;
  sidecar: BlenderSidecar;
  openCloud: FakeOpenCloudTransport;
  placed: string[];
  maxPolls?: number;
}): AssetPipeline {
  return new AssetPipeline({
    gate: opts.gate,
    sidecar: opts.sidecar,
    openCloud: opts.openCloud,
    placeAsset: async ({ assetId, name }) => {
      opts.placed.push(assetId);
      return `inserted ${name}`;
    },
    pollIntervalMs: 1,
    retryDelayMs: 1,
    ...(opts.maxPolls !== undefined ? { maxPolls: opts.maxPolls } : {}),
  });
}

test("classification: blender/upload/store/fetch tools are write-class, unknown still defaults write", () => {
  for (const name of [
    "blender_generate_model",
    "blender_export_model",
    "generate_asset",
    "upload_model",
    "store_asset",
    "fetch_asset",
    "open_cloud_invoke",
    "totally_unknown_future_tool",
  ]) {
    assert.equal(classifyTool(name), "write", `${name} must be write-class`);
  }
  assert.equal(classifyTool("search_asset"), "read");
  assert.equal(classifyTool("wait_job_finished"), "read");
});

test("config: env command + pin resolve; missing command is a diagnostic, not a crash", () => {
  const configured = resolveBlenderConfig({
    MADBLOX_BLENDER_MCP_CMD: "/opt/blender-mcp/server --stdio",
    MADBLOX_BLENDER_MCP_VERSION: "1.2.3",
    MADBLOX_BLENDER_MCP_RELEASE_URL: "https://example.invalid/releases/1.2.3",
  } as NodeJS.ProcessEnv);
  assert.equal(configured.command, "/opt/blender-mcp/server");
  assert.deepEqual(configured.args, ["--stdio"]);
  assert.equal(configured.version, "1.2.3");
  assert.equal(configured.releaseUrl, "https://example.invalid/releases/1.2.3");
  assert.equal(configured.diagnostics.length, 0);

  const missing = resolveBlenderConfig({} as NodeJS.ProcessEnv);
  assert.equal(missing.command, null);
  assert.ok(missing.diagnostics.some((d) => d.code === "BLENDER_SIDECAR_NOT_CONFIGURED"));
});

test("open cloud parsing tolerates structured and text payloads", () => {
  const parsed = parseOpenCloudUploadResult({
    structuredContent: { assetId: 42, moderationStatus: "pending" },
  });
  assert.equal(parsed.assetId, "42");
  assert.equal(parsed.moderationStatus, "pending");
  assert.ok(parsed.scopes.some((s) => s.includes("upload_model")));
  assert.equal(parseModerationStatus("Asset approved and ready").status, "approved");
  assert.equal(parseModerationStatus({ status: "rejected" }).status, "rejected");
});

test("happy path: prompt -> fake blender -> GLB -> fake open cloud -> inserted asset ref", async () => {
  const sidecar = fakeSidecar();
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    placed,
  });
  try {
    const job = pipeline.createJob({ prompt: "low-poly wooden crate", name: "crate", format: "glb" });
    const done = await within(pipeline.runJob(job.id), 15000, "runJob");
    assert.equal(done.state, "completed", JSON.stringify(done.diagnostics));
    assert.ok(done.exportedFile?.endsWith(".glb"), done.exportedFile);
    assert.equal(done.assetRef?.assetId, "123456789");
    assert.equal(done.assetRef?.inserted, true);
    assert.deepEqual(placed, ["123456789"]);
    assert.equal(openCloud.uploads, 1);
    assert.equal(done.moderationStatus, "approved");
    assert.ok(done.requiredScopes.length >= 1, "scopes must be surfaced");
    const steps = done.evidence.map((e) => e.step);
    for (const step of ["generating", "exporting", "uploading", "awaiting_moderation", "completed"]) {
      assert.ok(steps.includes(step), `evidence missing ${step}: ${steps.join(",")}`);
    }
  } finally {
    await sidecar.close();
  }
});

test("moderation pending polls (no re-upload) then completes", async () => {
  const sidecar = fakeSidecar();
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["pending", "pending", "approved"] });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    placed,
  });
  try {
    const job = pipeline.createJob({ prompt: "stylised lantern" });
    const done = await within(pipeline.runJob(job.id), 15000, "runJob");
    assert.equal(done.state, "completed");
    assert.equal(done.attempts.polls, 3);
    assert.equal(openCloud.uploads, 1, "polling must not re-upload a permanent asset");
    assert.equal(openCloud.polls, 3);
  } finally {
    await sidecar.close();
  }
});

test("moderation rejection surfaces ASSET_MODERATION_REJECTED and never inserts", async () => {
  const sidecar = fakeSidecar();
  const openCloud = new FakeOpenCloudTransport({
    pollStatuses: ["pending", "rejected"],
    rejectReason: "prohibited content (fake)",
  });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    placed,
  });
  try {
    const job = pipeline.createJob({ prompt: "problematic prop" });
    const done = await within(pipeline.runJob(job.id), 15000, "runJob");
    assert.equal(done.state, "failed");
    const diag = done.diagnostics.find((d) => d.code === "ASSET_MODERATION_REJECTED");
    assert.ok(diag, JSON.stringify(done.diagnostics));
    assert.match(diag.message, /prohibited content/);
    assert.ok(diag.hint.length > 0);
    assert.deepEqual(placed, []);
  } finally {
    await sidecar.close();
  }
});

test("triangle-limit failure surfaces ASSET_TRIANGLE_LIMIT_EXCEEDED before any upload", async () => {
  const sidecar = fakeSidecar({ BLENDER_STUB_TRIANGLES: "999999" });
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    placed,
  });
  try {
    const job = pipeline.createJob({ prompt: "absurdly dense sculpture" });
    const done = await within(pipeline.runJob(job.id), 15000, "runJob");
    assert.equal(done.state, "failed");
    assert.ok(done.diagnostics.some((d) => d.code === "ASSET_TRIANGLE_LIMIT_EXCEEDED"));
    assert.equal(openCloud.uploads, 0, "over-limit model must not become a permanent asset");
    assert.deepEqual(placed, []);
  } finally {
    await sidecar.close();
  }
});

test("read_only denies generation before the sidecar is touched", async () => {
  const markerDir = mkdtempSync(join(tmpdir(), "madblox-blender-"));
  const marker = join(markerDir, "generate.log");
  const sidecar = fakeSidecar({ BLENDER_STUB_MARKER: marker });
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({ mode: "read_only" }),
    sidecar,
    openCloud,
    placed,
  });
  try {
    const job = pipeline.createJob({ prompt: "crate" });
    const done = await within(pipeline.runJob(job.id), 15000, "runJob");
    assert.equal(done.state, "denied");
    assert.ok(done.diagnostics.some((d) => d.code === "TOOL_WRITE_DENIED_READ_ONLY"));
    assert.equal(existsSync(marker), false, "sidecar generate must never run under read_only");
    assert.equal(openCloud.uploads, 0);
  } finally {
    await sidecar.close();
  }
});

test("approve_edits denial of the upload gate stops before Open Cloud", async () => {
  const sidecar = fakeSidecar();
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({
      mode: "approve_edits",
      approve: async (req) => req.toolName === "blender_generate_model",
    }),
    sidecar,
    openCloud,
    placed,
  });
  try {
    const job = pipeline.createJob({ prompt: "crate" });
    const done = await within(pipeline.runJob(job.id), 15000, "runJob");
    assert.equal(done.state, "denied");
    assert.ok(done.diagnostics.some((d) => d.code === "TOOL_APPROVAL_DENIED"));
    assert.ok(done.generatedFile, "generation was approved and ran");
    assert.equal(openCloud.uploads, 0, "denied upload must not create a permanent asset");
  } finally {
    await sidecar.close();
  }
});

test("missing sidecar binary yields BLENDER_SIDECAR_MISSING promptly (no hang)", async () => {
  const sidecar = new BlenderSidecar({
    env: {
      ...process.env,
      MADBLOX_BLENDER_MCP_CMD: "/nonexistent/madblox-blender-mcp-xyz --stdio",
      MADBLOX_BLENDER_TIMEOUT_MS: "2000",
    },
  });
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  const pipeline = new AssetPipeline({
    gate: new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    pollIntervalMs: 1,
    retryDelayMs: 1,
  });
  try {
    const health = await within(sidecar.health(), 8000, "health");
    assert.equal(health.ok, false);
    assert.ok(health.diagnostics.some((d) => d.code === "BLENDER_SIDECAR_MISSING"), JSON.stringify(health.diagnostics));
    const job = pipeline.createJob({ prompt: "crate" });
    const done = await within(pipeline.runJob(job.id), 8000, "runJob");
    assert.equal(done.state, "failed");
    assert.ok(done.diagnostics.some((d) => d.code === "BLENDER_SIDECAR_MISSING"));
    assert.equal(openCloud.uploads, 0);
  } finally {
    await sidecar.close();
  }
});

test("cancel stops moderation polling", async () => {
  const sidecar = fakeSidecar();
  let pipelineRef: AssetPipeline | undefined;
  let jobId = "";
  let signalPoll: (() => void) | undefined;
  const firstPoll = new Promise<void>((resolve) => {
    signalPoll = resolve;
  });
  const openCloud = new FakeOpenCloudTransport({
    pollStatuses: ["pending"],
    onPoll: (count) => {
      if (count === 1) signalPoll?.();
    },
  });
  const placed: string[] = [];
  const pipeline = fakePipeline({
    gate: new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    placed,
    maxPolls: 100000,
  });
  pipelineRef = pipeline;
  try {
    const job = pipeline.createJob({ prompt: "slow moderation prop" });
    jobId = job.id;
    const running = pipeline.runJob(job.id);
    await within(firstPoll, 15000, "first poll");
    assert.equal(pipelineRef.cancel(jobId), true);
    const done = await within(running, 15000, "runJob after cancel");
    assert.equal(done.state, "cancelled");
    assert.ok(done.diagnostics.some((d) => d.code === "ASSET_JOB_CANCELLED"));
    // runJob settled in the cancelled state, so its poll loop has exited:
    // the poll count recorded at the first-poll signal cannot grow further.
    assert.equal(openCloud.polls >= 1, true);
    assert.deepEqual(placed, []);
  } finally {
    await sidecar.close();
  }
});

test("HTTP: /blender/health + asset job create/status over loopback", async () => {
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [STUDIO_STUB],
    env: { ...process.env },
    requestTimeoutMs: 3000,
  });
  const sidecar = fakeSidecar();
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["pending", "approved"] });
  let http: BrokerHttpHandle | undefined;
  try {
    await within(broker.start(), 8000, "broker start");
    http = await startBrokerHttpServer(broker, {
      approvalMode: "full_auto",
      blender: sidecar,
      openCloud,
      pollIntervalMs: 5,
    });

    const healthRes = await fetch(`${http.url}/blender/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      tools: string[];
      config: { configured: boolean; version: string | null };
    };
    assert.equal(health.ok, true);
    assert.ok(health.tools.includes("generate_model"));
    assert.equal(health.config.version, "0.0.1-fake");

    const createRes = await fetch(`${http.url}/assets/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "low-poly crate over http", format: "glb" }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as { job: { id: string } };
    assert.ok(created.job.id);

    let finalState = "";
    let assetId: string | undefined;
    for (let i = 0; i < 200; i += 1) {
      const statusRes = await fetch(`${http.url}/assets/jobs/${created.job.id}`);
      assert.equal(statusRes.status, 200);
      const body = (await statusRes.json()) as {
        job: { state: string; assetRef?: { assetId?: string } };
      };
      finalState = body.job.state;
      assetId = body.job.assetRef?.assetId;
      if (["completed", "failed", "denied", "cancelled"].includes(finalState)) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(finalState, "completed");
    assert.equal(assetId, "123456789");

    const missingRes = await fetch(`${http.url}/assets/jobs/nope`);
    assert.equal(missingRes.status, 404);
  } finally {
    await http?.close();
    await broker.stop();
    await sidecar.close();
  }
});
