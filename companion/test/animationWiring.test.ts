import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { StudioMcpBroker } from "../src/broker";
import { startBrokerHttpServer, type BrokerHttpHandle } from "../src/httpServer";
import { REQUIRED_R6_BONES } from "../src/animation/rig";
import type { BlenderSidecarLike } from "../src/blender/sidecar";
import { FakeOpenCloudTransport } from "./assets/fakeOpenCloud";

/**
 * Issue #25 wiring proof: the animation routes (#8 factory) mounted on
 * the real companion HTTP server over loopback. Headless fakes only:
 * stub Studio MCP broker (test/stubMcp.ts, real Studio absent), a fake
 * Blender sidecar (BlenderSidecarLike, valid R6 rig) and the scripted
 * FakeOpenCloudTransport. The server DEFAULT AnimationJobService
 * construction is exercised (shared gate/sidecar/openCloud, default
 * screenshot audit capture over the stub broker, shared
 * studioInsertAsset) — no service is injected via options.animation.
 */

const STUB_SERVER = join(__dirname, "stubMcp.js");

interface JobBody {
  id: string;
  state: string;
  assetRef?: { assetId?: string; inserted?: boolean };
  audit?: { status: string; frames: unknown[] };
}
interface JobResponse {
  job: JobBody;
}
interface AuditResponse {
  audit: { status: string; frames: unknown[] };
  job: JobBody;
}
interface ErrorResponse {
  error?: { code?: string };
}

class FakeSidecar implements BlenderSidecarLike {
  generateCalls = 0;
  exportCalls = 0;
  async health() {
    return {
      ok: true,
      state: "ready" as const,
      diagnostics: [],
      tools: ["blender_generate_model", "blender_export_model"],
      config: {
        configured: true,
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
      raw: { bones: [...REQUIRED_R6_BONES], clips: ["Wave"] },
    };
  }
  async exportModel() {
    this.exportCalls += 1;
    return {
      filePath: "/fake/char.fbx",
      triangleCount: 1200,
      raw: { bones: [...REQUIRED_R6_BONES], clips: ["Wave"] },
    };
  }
  async close() {}
}

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as JobResponse };
}

test("HTTP wiring: create job, poll to audit, approve audit, completed with insert ref", async () => {
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [STUB_SERVER],
    env: { ...process.env },
    requestTimeoutMs: 3000,
  });
  const sidecar = new FakeSidecar();
  const openCloud = new FakeOpenCloudTransport({ pollStatuses: ["approved"] });
  let http: BrokerHttpHandle | undefined;
  try {
    await broker.start();
    http = await startBrokerHttpServer(broker, {
      approvalMode: "full_auto",
      blender: sidecar,
      openCloud,
      pollIntervalMs: 5,
    });

    // Default wiring: the handle exposes the server-built service.
    assert.equal(http.animation.listJobs().length, 0);

    const created = await postJson(http.url + "/animation/jobs", {
      prompt: "waving character",
      clipName: "Wave",
      rigType: "r6",
    });
    assert.equal(created.status, 202, JSON.stringify(created.body));
    const jobId = created.body.job.id;
    assert.ok(jobId);

    // Poll over HTTP until the audit is presented.
    let job: JobBody = created.body.job;
    for (let i = 0; i !== 300; i += 1) {
      const res = await fetch(http.url + "/animation/jobs/" + jobId);
      assert.equal(res.status, 200);
      job = ((await res.json()) as JobResponse).job;
      if (job.state === "awaiting_audit") break;
      if (job.state === "failed" || job.state === "denied") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(job.state, "awaiting_audit", JSON.stringify(job));
    assert.equal(job.audit?.status, "pending");
    assert.equal(job.audit?.frames.length, 6);
    // Audit gate: nothing inserted before approval.
    assert.equal(job.assetRef?.inserted, false);
    assert.equal(job.assetRef?.assetId, "123456789");
    assert.equal(openCloud.uploads, 1);
    assert.ok(sidecar.generateCalls >= 1);

    // Audit evidence route mirrors the job audit.
    const auditRes = await fetch(http.url + "/animation/jobs/" + jobId + "/audit");
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as AuditResponse;
    assert.equal(auditBody.audit.status, "pending");
    assert.equal(auditBody.audit.frames.length, 6);

    // Approve over HTTP: gated insert runs, job completes with insert ref.
    const decided = await postJson(http.url + "/animation/jobs/" + jobId + "/audit", {
      decision: "approve",
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.job.state, "completed");
    assert.equal(decided.body.job.audit?.status, "approved");
    assert.equal(decided.body.job.assetRef?.inserted, true);
    assert.equal(decided.body.job.assetRef?.assetId, "123456789");

    // Handle exposes the same service instance the routes used.
    assert.equal(http.animation.getJob(jobId)?.state, "completed");

    // Unknown job is a 404 diagnostic, never a hang.
    const missing = await fetch(http.url + "/animation/jobs/nope");
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as ErrorResponse;
    assert.equal(missingBody.error?.code, "ANIM_JOB_NOT_FOUND");
  } finally {
    await http?.close();
    await broker.stop();
    await sidecar.close();
  }
});
