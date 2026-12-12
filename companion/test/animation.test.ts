import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { AnimationJobService } from "../src/animation/job";
import {
  ScreenshotAuditCapture,
  type AuditCaptureLike,
  type AuditCaptureResult,
} from "../src/animation/audit";
import {
  registerAnimationRoutes,
  type AnimationHttpRequest,
  type AnimationRouter,
  type AnimationRouteHandler,
} from "../src/animation/http";
import { REQUIRED_R6_BONES, REQUIRED_R15_BONES, validateRig } from "../src/animation/rig";
import type { BlenderHealth, BlenderSidecarLike } from "../src/blender/sidecar";
import type { Diagnostic } from "../src/diagnostics";
import { classifyTool } from "../src/toolClassification";
import { FakeOpenCloudTransport } from "./assets/fakeOpenCloud";

/**
 * Issue #8 headless proof: fake Blender sidecar (BlenderSidecarLike)
 * + scripted fake Open Cloud (test/assets/fakeOpenCloud.ts) + fake
 * audit captures. No real Blender, Studio, or Open Cloud involved —
 * live criteria stay blocked on this machine (see src/animation/README.md).
 */

const rigRaw = (bones: readonly string[], clips: readonly string[]) => ({
  bones: [...bones],
  clips: [...clips],
});

class FakeSidecar implements BlenderSidecarLike {
  generateCalls = 0;
  exportCalls = 0;
  healthCalls = 0;
  constructor(
    private readonly opts: {
      bones?: readonly string[];
      clips?: readonly string[];
      healthy?: boolean;
      healthDiag?: Diagnostic;
    } = {},
  ) {}
  async health(): Promise<BlenderHealth> {
    this.healthCalls += 1;
    const ok = this.opts.healthy ?? true;
    return {
      ok,
      state: ok ? "ready" : "missing",
      diagnostics: ok
        ? []
        : [
            this.opts.healthDiag ?? {
              code: "BLENDER_SIDECAR_NOT_CONFIGURED",
              severity: "error",
              message: "Blender sidecar is not configured.",
              hint: "Set MADBLOX_BLENDER_MCP_CMD (see GET /blender/health).",
            },
          ],
      tools: ok ? ["blender_generate_model", "blender_export_model"] : [],
      config: {
        configured: ok,
        version: "0.0.0-fake",
        releaseUrl: null,
        generateTool: "blender_generate_model",
        exportTool: "blender_export_model",
      },
    };
  }
  async generate() {
    this.generateCalls += 1;
    return {
      filePath: "/fake/char.blend",
      triangleCount: 1200,
      raw: rigRaw(this.opts.bones ?? REQUIRED_R6_BONES, this.opts.clips ?? ["Wave"]),
    };
  }
  async exportModel() {
    this.exportCalls += 1;
    return {
      filePath: "/fake/char.fbx",
      triangleCount: 1200,
      raw: rigRaw(this.opts.bones ?? REQUIRED_R6_BONES, this.opts.clips ?? ["Wave"]),
    };
  }
  async close(): Promise<void> {}
}

class FakeAuditCapture implements AuditCaptureLike {
  calls = 0;
  lastInput: Parameters<AuditCaptureLike["capture"]>[0] | null = null;
  constructor(
    private readonly result?: AuditCaptureResult | (() => AuditCaptureResult),
    private readonly error?: Error,
  ) {}
  async capture(input: Parameters<AuditCaptureLike["capture"]>[0]): Promise<AuditCaptureResult> {
    this.calls += 1;
    this.lastInput = input;
    if (this.error) throw this.error;
    if (typeof this.result === "function") return this.result();
    if (this.result) return this.result;
    return {
      frames: Array.from({ length: input.frameCount }, (_, i) => ({
        index: i,
        captureId: `fake-audit-${input.jobId}-${i}`,
        summary: `fake frame ${i}`,
        raw: { fake: true, frame: i },
      })),
      previewRef: "/fake/audit.gif",
      summary: "fake GIF-style audit sequence",
    };
  }
}

function makeService(opts: {
  gate?: ApprovalGate;
  sidecar?: FakeSidecar;
  audit?: FakeAuditCapture;
  placed?: string[];
} = {}) {
  const sidecar = opts.sidecar ?? new FakeSidecar();
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  const placed = opts.placed ?? [];
  const audit = opts.audit ?? new FakeAuditCapture();
  const service = new AnimationJobService({
    gate: opts.gate ?? new ApprovalGate({ mode: "full_auto" }),
    sidecar,
    openCloud,
    auditCapture: audit,
    placeAsset: async ({ assetId, name }) => {
      placed.push(assetId);
      return `inserted ${name}`;
    },
    pollIntervalMs: 1,
    retryDelayMs: 1,
  });
  return { service, sidecar, openCloud, placed, audit };
}

test("classification: audit capture is read-class; generate/insert gates are write-class", () => {
  assert.equal(classifyTool("screen_capture"), "read");
  assert.equal(classifyTool("generate_animation"), "write");
  assert.equal(classifyTool("fetch_asset"), "write");
  assert.equal(classifyTool("blender_generate_model"), "write");
});

test("rig validation: authentic R6/R15 bones + named clip required", () => {
  const ok = validateRig("r6", { bones: [...REQUIRED_R6_BONES], clips: ["Wave"] }, "Wave");
  assert.equal(ok.valid, true);
  const noLeg = validateRig(
    "r6",
    { bones: REQUIRED_R6_BONES.filter((b) => b !== "Left Leg"), clips: ["Wave"] },
    "Wave",
  );
  assert.equal(noLeg.valid, false);
  assert.deepEqual(noLeg.missingBones, ["Left Leg"]);
  const r15 = validateRig("r15", { bones: [...REQUIRED_R6_BONES], clips: [] });
  assert.equal(r15.valid, false);
  assert.ok(r15.missingBones.includes("UpperTorso"));
  assert.equal(validateRig("r15", { bones: [...REQUIRED_R15_BONES], clips: ["Idle"] }).valid, true);
});

test("happy path: prompt -> rigged -> audit presented -> approve -> inserted ref", async () => {
  const { service, placed, audit, openCloud } = makeService();
  const job = service.createJob({ prompt: "waving character", clipName: "Wave", studioId: "s1" });
  const ran = await service.runJob(job.id);
  // Audit blocks BEFORE insert: resting in awaiting_audit with frames.
  assert.equal(ran.state, "awaiting_audit");
  assert.equal(ran.audit?.status, "pending");
  assert.equal(ran.audit?.frames.length, 6);
  assert.equal(ran.audit?.previewRef, "/fake/audit.gif");
  assert.equal(ran.rig?.validation.valid, true);
  assert.deepEqual(placed, [], "insert must not run before audit approval");
  assert.equal(audit.calls, 1);
  assert.equal(openCloud.uploads, 1);

  const done = await service.submitAuditDecision(job.id, "approve");
  assert.equal(done.state, "completed");
  assert.equal(done.audit?.status, "approved");
  assert.deepEqual(placed, ["123456789"]);
  assert.equal(done.assetRef?.inserted, true);
  assert.equal(done.assetRef?.assetId, "123456789");
});

test("audit reject blocks insert (terminal audit_rejected, inserter never called)", async () => {
  const { service, placed } = makeService();
  const job = service.createJob({ prompt: "waving character", clipName: "Wave" });
  await service.runJob(job.id);
  const rejected = await service.submitAuditDecision(job.id, "reject", "feet slide through floor");
  assert.equal(rejected.state, "audit_rejected");
  assert.equal(rejected.audit?.status, "rejected");
  assert.equal(rejected.audit?.decisionReason, "feet slide through floor");
  assert.deepEqual(placed, []);
  assert.ok(rejected.diagnostics.some((d) => d.code === "ANIM_AUDIT_REJECTED"));
  // Decision is not repeatable from a terminal state.
  await assert.rejects(() => service.submitAuditDecision(job.id, "approve"), /awaiting_audit/);
});

test("invalid rig: ANIM_RIG_INVALID diagnostic, nothing uploaded or inserted", async () => {
  const sidecar = new FakeSidecar({ bones: ["Torso", "Head"], clips: ["Wave"] });
  const { service, placed, openCloud, audit } = makeService({ sidecar });
  const job = service.createJob({ prompt: "waving character", clipName: "Wave" });
  const ran = await service.runJob(job.id);
  assert.equal(ran.state, "failed");
  const diag = ran.diagnostics.find((d) => d.code === "ANIM_RIG_INVALID");
  assert.ok(diag, `expected ANIM_RIG_INVALID, got ${JSON.stringify(ran.diagnostics)}`);
  assert.match(diag.message, /Left Leg/);
  assert.match(diag.hint, /authentic premade/);
  assert.equal(openCloud.uploads, 0, "invalid rig must fail before permanent upload");
  assert.deepEqual(placed, []);
  assert.equal(audit.calls, 0);
});

test("read_only denies generate: denied state, sidecar never touched", async () => {
  const sidecar = new FakeSidecar();
  const { service, placed } = makeService({
    sidecar,
    gate: new ApprovalGate({ mode: "read_only" }),
  });
  const job = service.createJob({ prompt: "waving character", clipName: "Wave" });
  const ran = await service.runJob(job.id);
  assert.equal(ran.state, "denied");
  assert.equal(sidecar.generateCalls, 0);
  assert.equal(sidecar.healthCalls, 0);
  assert.deepEqual(placed, []);
  assert.ok(ran.diagnostics.some((d) => d.code === "TOOL_WRITE_DENIED_READ_ONLY"));
});

test("missing sidecar: actionable BLENDER diagnostic, failed terminal, no hang", async () => {
  const sidecar = new FakeSidecar({ healthy: false });
  const { service, placed } = makeService({ sidecar });
  const job = service.createJob({ prompt: "waving character" });
  const ran = await Promise.race([
    service.runJob(job.id),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("runJob hung")), 5000)),
  ]);
  assert.equal(ran.state, "failed");
  assert.equal(sidecar.generateCalls, 0);
  assert.deepEqual(placed, []);
  const diag = ran.diagnostics.find((d) => d.code.startsWith("BLENDER_"));
  assert.ok(diag, `expected BLENDER_* diagnostic, got ${JSON.stringify(ran.diagnostics)}`);
  assert.match(diag.hint, /MADBLOX_BLENDER_MCP_CMD|health/);
});

test("empty audit capture fails the job instead of awaiting forever", async () => {
  const audit = new FakeAuditCapture({ frames: [], summary: "no frames" });
  const { service, placed } = makeService({ audit });
  const job = service.createJob({ prompt: "waving character" });
  const ran = await service.runJob(job.id);
  assert.equal(ran.state, "failed");
  assert.ok(ran.diagnostics.some((d) => d.code === "ANIM_AUDIT_CAPTURE_FAILED"));
  assert.deepEqual(placed, []);
});

test("screenshot audit adapter captures a frame sequence via the read tool", async () => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const capture = new ScreenshotAuditCapture({
    executor: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: `frame for ${String(args.capture_id)}` }] };
    },
  });
  const result = await capture.capture({
    jobId: "job-1",
    prompt: "wave",
    name: "wave",
    studioId: "s1",
    frameCount: 3,
  });
  assert.equal(result.frames.length, 3);
  assert.deepEqual(calls.map((c) => c.name), ["screen_capture", "screen_capture", "screen_capture"]);
  assert.equal(calls[0]?.args.studio_id, "s1");
  assert.equal(calls[1]?.args.capture_id, "anim-audit-job-1-1");
  assert.match(result.frames[0]?.summary ?? "", /frame for anim-audit-job-1-0/);
});

/** Minimal fake router implementing the factory's AnimationRouter. */
class FakeRouter implements AnimationRouter {
  private routes: { method: string; pattern: string; handler: AnimationRouteHandler }[] = [];
  addRoute(method: string, pattern: string, handler: AnimationRouteHandler): void {
    this.routes.push({ method, pattern, handler });
  }
  async handle(method: string, path: string, body?: unknown) {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const patternParts = route.pattern.split("/");
      const pathParts = path.split("/");
      if (patternParts.length !== pathParts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      patternParts.forEach((part, i) => {
        if (part.startsWith(":")) params[part.slice(1)] = pathParts[i] as string;
        else if (part !== pathParts[i]) ok = false;
      });
      if (!ok) continue;
      const request: AnimationHttpRequest = { method, path, params, query: {}, body };
      return route.handler(request);
    }
    return { status: 404, body: { error: { code: "NOT_FOUND" } } };
  }
}

async function waitForState(
  service: AnimationJobService,
  id: string,
  states: readonly string[],
  ms = 5000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const job = service.getJob(id);
    if (job && states.includes(job.state)) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`job ${id} never reached ${states.join("|")} (state=${service.getJob(id)?.state})`);
}

test("http factory: create -> poll audit -> approve via fake router; invalid bodies diagnosed", async () => {
  const { service, placed } = makeService();
  const router = new FakeRouter();
  registerAnimationRoutes(router, service);

  const bad = await router.handle("POST", "/animation/jobs", { rigType: "r99" });
  assert.equal(bad?.status, 400);

  const created = await router.handle("POST", "/animation/jobs", {
    prompt: "waving character",
    clipName: "Wave",
    rigType: "r6",
    auditFrameCount: 2,
  });
  assert.equal(created?.status, 202);
  const jobId = (created?.body as { job: { id: string } }).job.id;
  assert.ok(jobId);

  await waitForState(service, jobId, ["awaiting_audit", "failed", "denied"]);
  const auditRes = await router.handle("GET", `/animation/jobs/${jobId}/audit`);
  assert.equal(auditRes?.status, 200);
  const auditBody = auditRes?.body as { audit: { frames: unknown[]; status: string } };
  assert.equal(auditBody.audit.status, "pending");
  assert.equal(auditBody.audit.frames.length, 2);
  assert.deepEqual(placed, [], "no insert before audit POST");

  const decided = await router.handle("POST", `/animation/jobs/${jobId}/audit`, {
    decision: "approve",
  });
  assert.equal(decided?.status, 200);
  assert.equal((decided?.body as { job: { state: string } }).job.state, "completed");
  assert.deepEqual(placed, ["123456789"]);

  const missing = await router.handle("GET", "/animation/jobs/nope");
  assert.equal(missing?.status, 404);
  assert.equal((missing?.body as { error: { code: string } }).error.code, "ANIM_JOB_NOT_FOUND");

  const list = await router.handle("GET", "/animation/jobs");
  assert.equal(list?.status, 200);
  assert.equal((list?.body as { jobs: unknown[] }).jobs.length, 1);
});
