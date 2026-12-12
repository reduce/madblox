import { randomUUID } from "node:crypto";
import type { ApprovalGate } from "../approvals";
import type { Diagnostic } from "../diagnostics";
import type { BlenderSidecarLike } from "../blender/sidecar";
import {
  OPEN_CLOUD_UPLOAD_SCOPES,
  type ModerationStatus,
  type OpenCloudTransport,
} from "./openCloud";

/**
 * Headless Blender → Open Cloud asset pipeline (issue #7, research
 * §4.1–4.2, §5, §6 Phase 3).
 *
 * State machine per job:
 *   queued → generating → exporting → uploading → awaiting_moderation
 *          → checking_import → inserting → completed
 *   any active state → failed | denied | cancelled
 *
 * Gates (shared ApprovalGate, no fork): generation is gated as
 * `blender_generate_model` (write-class) before the sidecar is touched;
 * upload is gated as `upload_model` (write-class, transported via
 * `open_cloud_invoke`) before any permanent asset is created; insertion is gated as
 * `fetch_asset` (write-class). Moderation polling is part of the
 * approved upload operation (poll-don't-retry — research §4.2), so it
 * does not re-prompt per poll.
 *
 * Caps: generation retries are capped (`maxGenerateAttempts`), upload is
 * attempted **once** (a retry could create a duplicate permanent asset),
 * and moderation polling is capped (`maxPolls`). Triangle-limit checks
 * run before upload (and on any count the services report) so an
 * over-limit model fails locally instead of becoming a permanent asset.
 * The default triangle limit is a labelled guess — confirm against the
 * current official 3D-import limit (research §4.2 names the check, not
 * the number).
 */

export const BLENDER_GENERATE_GATE_TOOL = "blender_generate_model";
export const OPEN_CLOUD_UPLOAD_GATE_TOOL = "upload_model";
export const FETCH_ASSET_GATE_TOOL = "fetch_asset";

export type AssetJobState =
  | "queued"
  | "generating"
  | "exporting"
  | "uploading"
  | "awaiting_moderation"
  | "checking_import"
  | "inserting"
  | "completed"
  | "failed"
  | "denied"
  | "cancelled";

export const TERMINAL_ASSET_STATES: readonly AssetJobState[] = [
  "completed",
  "failed",
  "denied",
  "cancelled",
];

export interface AssetJobSpec {
  prompt: string;
  name?: string;
  description?: string;
  format?: "glb" | "fbx";
  studioId?: string;
}

export interface AssetJobEvidenceEntry {
  at: string;
  step: string;
  detail: string;
}

export interface AssetJobHistoryEntry {
  state: AssetJobState;
  at: string;
  note?: string;
}

export interface AssetRef {
  assetId?: string;
  operationId?: string;
  inserted: boolean;
  insertSummary?: string;
}

export interface AssetJob {
  id: string;
  prompt: string;
  name: string;
  format: "glb" | "fbx";
  studioId?: string;
  state: AssetJobState;
  createdAt: string;
  updatedAt: string;
  generatedFile?: string;
  exportedFile?: string;
  triangleCount?: number;
  assetRef?: AssetRef;
  moderationStatus?: ModerationStatus | "unknown";
  /** Open Cloud scopes this job's upload requires (surfaced, credential-free). */
  requiredScopes: readonly string[];
  attempts: { generate: number; upload: number; polls: number; export: number };
  evidence: AssetJobEvidenceEntry[];
  history: AssetJobHistoryEntry[];
  diagnostics: Diagnostic[];
}

export interface AssetPipelineDeps {
  gate: ApprovalGate;
  sidecar: BlenderSidecarLike;
  openCloud: OpenCloudTransport;
  /** Inserts an approved asset into the place; result summarised into evidence. */
  placeAsset?: (input: {
    assetId: string;
    name: string;
    studioId?: string;
  }) => Promise<unknown>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Total generation attempts including the first (default 2). */
  maxGenerateAttempts?: number;
  maxPolls?: number;
  pollIntervalMs?: number;
  retryDelayMs?: number;
  /** Local pre-upload limit; over-limit models never upload (default 20000, GUESS). */
  triangleLimit?: number;
}

export const DEFAULT_TRIANGLE_LIMIT = 20000;

function isTerminal(state: AssetJobState): boolean {
  return (TERMINAL_ASSET_STATES as readonly string[]).includes(state);
}

export class AssetPipeline {
  private readonly jobs = new Map<string, AssetJob>();
  private readonly cancelled = new Set<string>();
  private readonly gate: ApprovalGate;
  private readonly sidecar: BlenderSidecarLike;
  private readonly openCloud: OpenCloudTransport;
  private readonly placeAsset: AssetPipelineDeps["placeAsset"];
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxGenerateAttempts: number;
  private readonly maxPolls: number;
  private readonly pollIntervalMs: number;
  private readonly retryDelayMs: number;
  private readonly triangleLimit: number;

  constructor(deps: AssetPipelineDeps) {
    this.gate = deps.gate;
    this.sidecar = deps.sidecar;
    this.openCloud = deps.openCloud;
    this.placeAsset = deps.placeAsset;
    this.now = deps.now ?? (() => new Date());
    this.sleep =
      deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.maxGenerateAttempts = Math.max(1, deps.maxGenerateAttempts ?? 2);
    this.maxPolls = Math.max(0, deps.maxPolls ?? 30);
    this.pollIntervalMs = Math.max(0, deps.pollIntervalMs ?? 5000);
    this.retryDelayMs = Math.max(0, deps.retryDelayMs ?? 250);
    this.triangleLimit = deps.triangleLimit ?? DEFAULT_TRIANGLE_LIMIT;
  }

  createJob(spec: AssetJobSpec): AssetJob {
    const format = spec.format ?? "glb";
    const at = this.now().toISOString();
    const job: AssetJob = {
      id: randomUUID(),
      prompt: spec.prompt,
      name: spec.name?.trim() || spec.prompt.trim().slice(0, 60) || "madblox-asset",
      format,
      ...(spec.studioId ? { studioId: spec.studioId } : {}),
      state: "queued",
      createdAt: at,
      updatedAt: at,
      requiredScopes: [...OPEN_CLOUD_UPLOAD_SCOPES],
      attempts: { generate: 0, upload: 0, polls: 0, export: 0 },
      evidence: [],
      history: [{ state: "queued", at }],
      diagnostics: [],
    };
    this.jobs.set(job.id, job);
    this.addEvidence(job, "queued", `prompt: ${spec.prompt}`);
    return job;
  }

  getJob(id: string): AssetJob | undefined {
    return this.jobs.get(id);
  }

  listJobs(): AssetJob[] {
    return [...this.jobs.values()];
  }

  /** Cooperative cancel: checked between steps and between polls. */
  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || isTerminal(job.state)) return false;
    this.cancelled.add(id);
    return true;
  }

  cancelAll(): void {
    for (const job of this.jobs.values()) {
      if (!isTerminal(job.state)) this.cancelled.add(job.id);
    }
  }

  private addEvidence(job: AssetJob, step: string, detail: string): void {
    job.evidence.push({ at: this.now().toISOString(), step, detail });
  }

  private transition(job: AssetJob, state: AssetJobState, note?: string): void {
    job.state = state;
    job.updatedAt = this.now().toISOString();
    job.history.push({ state, at: job.updatedAt, ...(note ? { note } : {}) });
  }

  private fail(job: AssetJob, diagnostic: Diagnostic): AssetJob {
    job.diagnostics.push(diagnostic);
    this.addEvidence(job, "failed", `${diagnostic.code}: ${diagnostic.message}`);
    this.transition(job, "failed", diagnostic.code);
    return job;
  }

  private deny(job: AssetJob, diagnostic: Diagnostic): AssetJob {
    job.diagnostics.push(diagnostic);
    this.addEvidence(job, "denied", `${diagnostic.code}: ${diagnostic.message}`);
    this.transition(job, "denied", diagnostic.code);
    return job;
  }

  private cancelJob(job: AssetJob): AssetJob {
    job.diagnostics.push({
      code: "ASSET_JOB_CANCELLED",
      severity: "warn",
      message: `Asset job for "${job.name}" was cancelled before completion.`,
      hint: "Re-run the job if you still want the asset; any already-uploaded permanent asset is recorded in the job evidence.",
    });
    this.addEvidence(job, "cancelled", `cancelled in state ${job.state}`);
    this.transition(job, "cancelled");
    return job;
  }

  private checkCancelled(job: AssetJob): boolean {
    return this.cancelled.has(job.id);
  }

  /** Run one job to a terminal state. Never throws. */
  async runJob(id: string): Promise<AssetJob> {
    const job = this.jobs.get(id);
    if (!job) {
      throw new Error(`Unknown asset job "${id}".`);
    }
    if (isTerminal(job.state)) return job;
    try {
      return await this.execute(job);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const sidecarCode = /^(BLENDER_[A-Z_]+):/.exec(detail)?.[1];
      return this.fail(job, {
        code: sidecarCode ?? "ASSET_PIPELINE_ERROR",
        severity: "error",
        message: `Asset job "${job.name}" failed: ${detail}`,
        hint: sidecarCode
          ? "Fix the sidecar problem (see the diagnostic from GET /blender/health), then create a new job — this job will not resume."
          : "This is a pipeline failure, not a moderation result. Check the job evidence, fix the cause, and create a new job.",
      });
    }
  }

  private async execute(job: AssetJob): Promise<AssetJob> {
    // --- Generate (gated before the sidecar is touched) ---
    const genDecision = await this.gate.decide(BLENDER_GENERATE_GATE_TOOL, {
      prompt: job.prompt,
      name: job.name,
      format: job.format,
    });
    if (!genDecision.allowed) return this.deny(job, genDecision.diagnostic as Diagnostic);
    if (this.checkCancelled(job)) return this.cancelJob(job);

    const health = await this.sidecar.health();
    if (!health.ok) {
      const diag =
        health.diagnostics.find((d) => d.code.startsWith("BLENDER_") && d.severity === "error") ??
        health.diagnostics[health.diagnostics.length - 1];
      return this.fail(
        job,
        diag ?? {
          code: "BLENDER_SIDECAR_UNAVAILABLE",
          severity: "error",
          message: "Blender sidecar is unavailable.",
          hint: "See GET /blender/health for the sidecar diagnostic.",
        },
      );
    }
    job.diagnostics.push(...health.diagnostics);

    this.transition(job, "generating");
    let generatedFile: string | undefined;
    let lastError = "";
    while (job.attempts.generate < this.maxGenerateAttempts) {
      job.attempts.generate += 1;
      try {
        const result = await this.sidecar.generate({
          prompt: job.prompt,
          name: job.name,
          format: job.format,
        });
        generatedFile = result.filePath;
        if (result.triangleCount !== undefined) job.triangleCount = result.triangleCount;
        if (generatedFile) break;
        lastError = "sidecar returned no generated file path";
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      this.addEvidence(
        job,
        "generating",
        `attempt ${job.attempts.generate} failed: ${lastError}`,
      );
      if (job.attempts.generate < this.maxGenerateAttempts && this.retryDelayMs > 0) {
        await this.sleep(this.retryDelayMs);
      }
      if (this.checkCancelled(job)) return this.cancelJob(job);
    }
    if (!generatedFile) {
      const sidecarCode = /^(BLENDER_[A-Z_]+):/.exec(lastError)?.[1];
      return this.fail(job, {
        code: sidecarCode ?? "ASSET_GENERATE_FAILED",
        severity: "error",
        message: `Blender sidecar did not produce a model file after ${job.attempts.generate} attempt(s): ${lastError}`,
        hint: "Check the sidecar with GET /blender/health, simplify the prompt/spec, then create a new job.",
      });
    }
    job.generatedFile = generatedFile;
    this.addEvidence(job, "generating", `generated ${generatedFile}`);

    // --- Export (local conversion, part of the approved generation) ---
    if (this.checkCancelled(job)) return this.cancelJob(job);
    this.transition(job, "exporting");
    job.attempts.export += 1;
    const exported = await this.sidecar.exportModel(generatedFile, job.format);
    const exportedFile = exported.filePath ?? generatedFile;
    if (exported.triangleCount !== undefined) job.triangleCount = exported.triangleCount;
    job.exportedFile = exportedFile;
    this.addEvidence(job, "exporting", `exported ${exportedFile} (${job.format.toUpperCase()})`);

    // --- Triangle-limit check BEFORE any permanent upload ---
    if (job.triangleCount !== undefined && job.triangleCount > this.triangleLimit) {
      return this.fail(job, {
        code: "ASSET_TRIANGLE_LIMIT_EXCEEDED",
        severity: "error",
        message: `Model has ${job.triangleCount} triangles, over the ${this.triangleLimit}-triangle import limit; nothing was uploaded.`,
        hint: "Ask the sidecar for a lower-density model (reduce segment/subdivision counts, decimate, or simplify the spec), then create a new job. Checking before upload avoids creating a permanent over-limit asset.",
      });
    }

    // --- Upload via Open Cloud (gated; credential-free through Studio) ---
    if (this.checkCancelled(job)) return this.cancelJob(job);
    const uploadDecision = await this.gate.decide(OPEN_CLOUD_UPLOAD_GATE_TOOL, {
      operation: "upload_model",
      filePath: exportedFile,
      name: job.name,
      format: job.format,
      scopes: [...OPEN_CLOUD_UPLOAD_SCOPES],
    });
    if (!uploadDecision.allowed) return this.deny(job, uploadDecision.diagnostic as Diagnostic);

    this.transition(job, "uploading");
    job.attempts.upload += 1;
    const upload = await this.openCloud.uploadModel({
      filePath: exportedFile,
      name: job.name,
      format: job.format,
      ...(job.studioId ? { studioId: job.studioId } : {}),
    });
    if (upload.triangleCount !== undefined) job.triangleCount = upload.triangleCount;
    if (upload.moderationStatus) job.moderationStatus = upload.moderationStatus;
    const assetId = upload.assetId;
    job.assetRef = {
      ...(assetId ? { assetId } : {}),
      ...(upload.operationId ? { operationId: upload.operationId } : {}),
      inserted: false,
    };
    this.addEvidence(
      job,
      "uploading",
      `uploaded ${exportedFile} scopes=[${OPEN_CLOUD_UPLOAD_SCOPES.join(", ")}] assetId=${assetId ?? "(none returned)"}`,
    );

    // Service-side limit may only surface after upload.
    if (job.triangleCount !== undefined && job.triangleCount > this.triangleLimit) {
      return this.fail(job, {
        code: "ASSET_TRIANGLE_LIMIT_EXCEEDED",
        severity: "error",
        message: `Open Cloud reports ${job.triangleCount} triangles, over the ${this.triangleLimit}-triangle import limit.`,
        hint: "The uploaded asset is permanent and cannot be deleted via Open Cloud; generate a lower-density model and upload that instead. Do not re-upload the same file.",
      });
    }

    // --- Moderation polling (poll, don't re-upload) ---
    if (job.moderationStatus !== "approved") {
      this.transition(job, "awaiting_moderation");
      const pollId = assetId ?? upload.operationId;
      if (!pollId) {
        return this.fail(job, {
          code: "ASSET_IMPORT_FAILED",
          severity: "error",
          message: "Open Cloud upload returned neither an asset id nor an operation id; import cannot be tracked.",
          hint: "Check the asset in Creator Dashboard / the approved upload folder, then create a new job if it never arrived. Do not blindly re-upload (assets are permanent).",
        });
      }
      let status: ModerationStatus | "unknown" = job.moderationStatus ?? "unknown";
      while (status !== "approved" && status !== "rejected") {
        if (job.attempts.polls >= this.maxPolls) {
          return this.fail(job, {
            code: "ASSET_MODERATION_TIMEOUT",
            severity: "error",
            message: `Asset ${assetId ?? upload.operationId} is still "${status}" after ${job.attempts.polls} poll(s); moderation may simply be slow.`,
            hint: "Wait and check the asset in Creator Dashboard. Polling is capped here and the upload is NOT retried (it is permanent); create a follow-up only if the asset never appears.",
          });
        }
        if (this.pollIntervalMs > 0) await this.sleep(this.pollIntervalMs);
        if (this.checkCancelled(job)) return this.cancelJob(job);
        job.attempts.polls += 1;
        const polled = await this.openCloud.getAssetStatus(pollId, job.studioId);
        status = polled.status;
        job.moderationStatus = status;
        if (polled.triangleCount !== undefined) job.triangleCount = polled.triangleCount;
        this.addEvidence(job, "awaiting_moderation", `poll ${job.attempts.polls}: ${status}`);
        if (status === "rejected") {
          return this.fail(job, {
            code: "ASSET_MODERATION_REJECTED",
            severity: "error",
            message: `Open Cloud moderation rejected asset ${assetId ?? pollId}${polled.reason ? `: ${polled.reason}` : ""}.`,
            hint: "Revise the prompt/spec (content, branding, or likeness issues are common causes) and create a new job. The rejected upload is permanent but will not be inserted into the place.",
          });
        }
        if (status === "unknown") {
          return this.fail(job, {
            code: "ASSET_IMPORT_FAILED",
            severity: "error",
            message: `Moderation status for asset ${assetId ?? pollId} could not be read (unknown status after upload).`,
            hint: "Check the asset in Creator Dashboard, then create a new job if needed. The upload already happened and is permanent — do not re-upload blindly.",
          });
        }
      }
    }
    job.moderationStatus = "approved";
    if (job.triangleCount !== undefined && job.triangleCount > this.triangleLimit) {
      return this.fail(job, {
        code: "ASSET_TRIANGLE_LIMIT_EXCEEDED",
        severity: "error",
        message: `Asset reports ${job.triangleCount} triangles, over the ${this.triangleLimit}-triangle import limit.`,
        hint: "Generate a lower-density model and upload that instead; the over-limit asset is permanent and cannot be deleted via Open Cloud.",
      });
    }

    // --- Import check + in-place insertion ---
    this.transition(job, "checking_import");
    this.addEvidence(
      job,
      "checking_import",
      `moderation approved; triangleCount=${job.triangleCount ?? "unreported"} (limit ${this.triangleLimit})`,
    );
    if (this.checkCancelled(job)) return this.cancelJob(job);

    if (assetId && this.placeAsset) {
      const insertDecision = await this.gate.decide(FETCH_ASSET_GATE_TOOL, {
        assetId,
        name: job.name,
        ...(job.studioId ? { studio_id: job.studioId } : {}),
      });
      if (!insertDecision.allowed) return this.deny(job, insertDecision.diagnostic as Diagnostic);
      this.transition(job, "inserting");
      try {
        const inserted = await this.placeAsset({
          assetId,
          name: job.name,
          ...(job.studioId ? { studioId: job.studioId } : {}),
        });
        job.assetRef = {
          ...job.assetRef,
          assetId,
          inserted: true,
          insertSummary: String(inserted ?? "inserted").slice(0, 300),
        };
        this.addEvidence(job, "inserting", `inserted asset ${assetId} into place`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return this.fail(job, {
          code: "ASSET_IMPORT_FAILED",
          severity: "error",
          message: `Asset ${assetId} is approved but could not be inserted into the place: ${detail}`,
          hint: "Insert the asset manually from Creator Dashboard/Studio (it is permanent and already approved), fix scale/rotation/textures per the official import workflow, then re-check the place.",
        });
      }
    } else {
      this.addEvidence(
        job,
        "inserting",
        assetId
          ? "no place inserter configured; asset recorded without insertion"
          : "no asset id returned; nothing to insert",
      );
    }

    this.transition(job, "completed");
    this.addEvidence(job, "completed", `assetRef=${JSON.stringify(job.assetRef ?? {})}`);
    return job;
  }
}
