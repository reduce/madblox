import { randomUUID } from "node:crypto";
import type { ApprovalGate } from "../approvals";
import {
  AssetPipeline,
  FETCH_ASSET_GATE_TOOL,
  type AssetJob,
  type AssetJobSpec,
  type AssetRef,
} from "../assets/pipeline";
import type { OpenCloudTransport } from "../assets/openCloud";
import type { BlenderSidecarLike } from "../blender/sidecar";
import type { ToolExecutor } from "../chatTurn";
import type { Diagnostic } from "../diagnostics";
import { PLAYTEST_SCREENSHOT_TOOL } from "../playtest/session";
import {
  ScreenshotAuditCapture,
  type AuditCaptureLike,
  type AuditFrame,
} from "./audit";
import {
  rawRigInspector,
  validateRig,
  type RigInspection,
  type RigInspectorLike,
  type RigType,
  type RigValidation,
} from "./rig";

/**
 * Animation job core (issue #8, research §3.5 + §6 Phase 3).
 *
 * Job state machine:
 *   queued → generating → validating_rig → capturing_audit
 *          → awaiting_audit → inserting → completed
 *   any active state → failed | denied | cancelled
 *   awaiting_audit --reject--> audit_rejected   (terminal, no insert)
 *
 * Generation/upload/moderation are delegated to the merged
 * {@link AssetPipeline} (#7) built WITHOUT a place inserter, so the
 * pipeline stops at an approved-but-uninserted {@link AssetRef}. The
 * animation job then (1) validates the rig, (2) captures visual
 * audit frames and *blocks in `awaiting_audit`* with the audit
 * attached to the job — presented before insertion completes by
 * construction — and (3) only on an explicit audit approval runs
 * the gated insert. `generate` gating happens inside the pipeline
 * (`blender_generate_model`, write-class); audit capture is gated as
 * the read-class `screen_capture` (always allowed, never prompts);
 * insertion is gated as `fetch_asset` (write-class). All through
 * the shared gate — no fork.
 *
 * Rig validation happens at export time, via a wrapping sidecar, so
 * an invalid rig fails *before* any permanent Open Cloud upload.
 * When a prebuilt pipeline is injected instead, the same validation
 * runs on its exported file after completion (and insertion is
 * still blocked; the upload, however, has already happened — noted
 * in the diagnostic).
 *
 * No hangs: every failure path lands in a terminal state with a
 * structured {@link Diagnostic}; `runJob` never throws for a known
 * job and never waits on a human (the audit wait is a resting
 * state, exited only by `submitAuditDecision`/`cancel`).
 */

export const ANIM_RIG_INVALID_CODE = "ANIM_RIG_INVALID";
const RIG_INVALID_PREFIX = "ANIM_RIG_INVALID:";

export type AnimationJobState =
  | "queued"
  | "generating"
  | "validating_rig"
  | "capturing_audit"
  | "awaiting_audit"
  | "inserting"
  | "completed"
  | "failed"
  | "denied"
  | "cancelled"
  | "audit_rejected";

export const TERMINAL_ANIMATION_STATES: readonly AnimationJobState[] = [
  "completed",
  "failed",
  "denied",
  "cancelled",
  "audit_rejected",
];

export interface AnimationJobSpec {
  prompt: string;
  name?: string;
  /** Authentic rig family the character must be built on. Default "r6". */
  rigType?: RigType;
  /** Animation clip/action name expected in the exported model. */
  clipName?: string;
  /** Export format; default "fbx" (Roblox animation import). GUESS. */
  format?: "glb" | "fbx";
  studioId?: string;
  /** Audit frames to capture (default 6, via the capture adapter). */
  auditFrameCount?: number;
}

export interface AnimationAuditEvidence {
  status: "pending" | "approved" | "rejected";
  capturedAt: string;
  frames: AuditFrame[];
  previewRef?: string;
  summary?: string;
  decidedAt?: string;
  decisionReason?: string;
}

export interface AnimationJob {
  id: string;
  prompt: string;
  name: string;
  rigType: RigType;
  clipName?: string;
  format: "glb" | "fbx";
  studioId?: string;
  auditFrameCount?: number;
  state: AnimationJobState;
  createdAt: string;
  updatedAt: string;
  /** Delegated #7 asset job backing generation/upload. */
  assetJobId?: string;
  generatedFile?: string;
  exportedFile?: string;
  rig?: RigInspection & { validation: RigValidation };
  assetRef?: AssetRef;
  audit?: AnimationAuditEvidence;
  attempts: { auditCaptures: number };
  evidence: { at: string; step: string; detail: string }[];
  history: { state: AnimationJobState; at: string; note?: string }[];
  diagnostics: Diagnostic[];
}

export interface AnimationJobDeps {
  /** Shared approval gate — same instance as /tools/call. */
  gate: ApprovalGate;
  /** Prebuilt #7 pipeline (must have been built without a place inserter). */
  pipeline?: AssetPipeline;
  /** Used to build the pipeline when `pipeline` is omitted. */
  sidecar?: BlenderSidecarLike;
  openCloud?: OpenCloudTransport;
  /** Inserts the audit-approved asset into the place (post-audit). */
  placeAsset?: (input: {
    assetId: string;
    name: string;
    studioId?: string;
  }) => Promise<unknown>;
  /** Audit frame capture; defaults to ScreenshotAuditCapture over `executor`. */
  auditCapture?: AuditCaptureLike;
  /** Broker-bound executor for the default screenshot audit capture. */
  executor?: ToolExecutor;
  /** Rig inspector; defaults to parsing sidecar result payloads. */
  rigInspector?: RigInspectorLike;
  now?: () => Date;
  pollIntervalMs?: number;
  maxPolls?: number;
  retryDelayMs?: number;
}

function isTerminal(state: AnimationJobState): boolean {
  return (TERMINAL_ANIMATION_STATES as readonly string[]).includes(state);
}

/** Sidecar wrapper: inspect the rig at export, before any upload. */
class RigCheckingSidecar implements BlenderSidecarLike {
  inspection: RigInspection | undefined;
  invalidDetail: string | undefined;
  private rigType: RigType = "r6";
  private expectedClip: string | undefined;

  constructor(
    private readonly inner: BlenderSidecarLike,
    private readonly inspectRig: RigInspectorLike,
    private readonly onInspection: (inspection: RigInspection) => void,
  ) {}

  /** Point validation at the job about to run (single-flight service). */
  setSpec(rigType: RigType, expectedClip: string | undefined): void {
    this.rigType = rigType;
    this.expectedClip = expectedClip;
    this.inspection = undefined;
    this.invalidDetail = undefined;
  }

  health() {
    return this.inner.health();
  }
  close() {
    return this.inner.close();
  }
  async generate(spec: Parameters<BlenderSidecarLike["generate"]>[0]) {
    const result = await this.inner.generate(spec);
    this.onInspection(
      (this.inspection = {
        ...(this.inspection ?? { bones: [], clips: [] }),
        raw: result.raw,
      }),
    );
    return result;
  }
  async exportModel(filePath: string, format: "glb" | "fbx") {
    const result = await this.inner.exportModel(filePath, format);
    const inspection = await this.inspectRig.inspect({
      filePath: result.filePath ?? filePath,
      raw: result.raw ?? this.inspection?.raw,
    });
    this.inspection = inspection;
    this.onInspection(inspection);
    const validation = validateRig(this.rigType, inspection, this.expectedClip);
    if (!validation.valid) {
      const detail =
        `missing bones [${validation.missingBones.join(", ") || "none"}]; ` +
        `missing clips [${validation.missingClips.join(", ") || "none"}] ` +
        `(reported bones: ${inspection.bones.join(", ") || "(none) reported"}; ` +
        `reported clips: ${inspection.clips.join(", ") || "(none) reported"})`;
      this.invalidDetail = detail;
      throw new Error(`${RIG_INVALID_PREFIX} ${detail}`);
    }
    return result;
  }
}

export class AnimationJobService {
  private readonly jobs = new Map<string, AnimationJob>();
  private readonly cancelled = new Set<string>();
  private readonly gate: ApprovalGate;
  private readonly pipeline: AssetPipeline;
  private readonly ownPipeline: boolean;
  private readonly placeAsset: AnimationJobDeps["placeAsset"];
  private readonly auditCapture: AuditCaptureLike;
  private readonly rigInspector: RigInspectorLike;
  private readonly now: () => Date;
  /** Rig inspection captured by the wrapping sidecar (per running job). */
  private lastInspection: RigInspection | undefined;
  private lastRigInvalidDetail: string | undefined;

  constructor(deps: AnimationJobDeps) {
    this.gate = deps.gate;
    this.placeAsset = deps.placeAsset;
    this.rigInspector = deps.rigInspector ?? rawRigInspector;
    this.now = deps.now ?? (() => new Date());
    if (!deps.auditCapture && !deps.executor) {
      throw new Error(
        "AnimationJobService requires an auditCapture or an executor for the default screenshot audit capture.",
      );
    }
    this.auditCapture =
      deps.auditCapture ?? new ScreenshotAuditCapture({ executor: deps.executor as ToolExecutor });
    if (deps.pipeline) {
      this.pipeline = deps.pipeline;
      this.ownPipeline = false;
    } else {
      if (!deps.sidecar || !deps.openCloud) {
        throw new Error(
          "AnimationJobService requires either a prebuilt pipeline or both sidecar and openCloud to build one.",
        );
      }
      this.ownPipeline = true;
      // The pipeline is built per-service; the rig-checking wrapper
      // reads the *current* job's rig spec via the closure targets
      // below (set in createJob before runJob starts the pipeline).
      const sidecar = new RigCheckingSidecar(deps.sidecar, this.rigInspector, (inspection) => {
        this.lastInspection = inspection;
        this.lastRigInvalidDetail = sidecar.invalidDetail;
      });
      this.rigCheckingSidecar = sidecar;
      this.pipeline = new AssetPipeline({
        gate: deps.gate,
        sidecar,
        openCloud: deps.openCloud,
        // No placeAsset: insertion waits for the visual audit (#8).
        ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
        ...(deps.maxPolls !== undefined ? { maxPolls: deps.maxPolls } : {}),
        ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {}),
      });
    }
  }

  private readonly rigCheckingSidecar?: RigCheckingSidecar;

  createJob(spec: AnimationJobSpec): AnimationJob {
    const at = this.now().toISOString();
    const job: AnimationJob = {
      id: randomUUID(),
      prompt: spec.prompt,
      name: spec.name?.trim() || spec.prompt.trim().slice(0, 60) || "madblox-animation",
      rigType: spec.rigType ?? "r6",
      ...(spec.clipName ? { clipName: spec.clipName } : {}),
      format: spec.format ?? "fbx",
      ...(spec.studioId ? { studioId: spec.studioId } : {}),
      state: "queued",
      createdAt: at,
      updatedAt: at,
      attempts: { auditCaptures: 0 },
      evidence: [],
      history: [{ state: "queued", at }],
      diagnostics: [],
    };
    if (spec.auditFrameCount !== undefined) job.auditFrameCount = spec.auditFrameCount;
    this.jobs.set(job.id, job);
    this.addEvidence(job, "queued", `prompt: ${spec.prompt} rig=${job.rigType}`);
    return job;
  }

  getJob(id: string): AnimationJob | undefined {
    return this.jobs.get(id);
  }

  listJobs(): AnimationJob[] {
    return [...this.jobs.values()];
  }

  /** The delegated asset pipeline (introspection/tests). */
  get assetPipeline(): AssetPipeline {
    return this.pipeline;
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || isTerminal(job.state)) return false;
    this.cancelled.add(id);
    if (job.assetJobId) this.pipeline.cancel(job.assetJobId);
    if (job.state === "awaiting_audit") {
      this.cancelJob(job);
    }
    return true;
  }

  private addEvidence(job: AnimationJob, step: string, detail: string): void {
    job.evidence.push({ at: this.now().toISOString(), step, detail });
  }

  private transition(job: AnimationJob, state: AnimationJobState, note?: string): void {
    job.state = state;
    job.updatedAt = this.now().toISOString();
    job.history.push({ state, at: job.updatedAt, ...(note ? { note } : {}) });
  }

  private fail(job: AnimationJob, diagnostic: Diagnostic): AnimationJob {
    job.diagnostics.push(diagnostic);
    this.addEvidence(job, "failed", `${diagnostic.code}: ${diagnostic.message}`);
    this.transition(job, "failed", diagnostic.code);
    return job;
  }

  private deny(job: AnimationJob, diagnostic: Diagnostic): AnimationJob {
    job.diagnostics.push(diagnostic);
    this.addEvidence(job, "denied", `${diagnostic.code}: ${diagnostic.message}`);
    this.transition(job, "denied", diagnostic.code);
    return job;
  }

  private cancelJob(job: AnimationJob): AnimationJob {
    job.diagnostics.push({
      code: "ANIM_JOB_CANCELLED",
      severity: "warn",
      message: `Animation job for "${job.name}" was cancelled before completion.`,
      hint: "Re-create the job if you still want the animation; any already-uploaded permanent asset is recorded in the job evidence.",
    });
    this.addEvidence(job, "cancelled", `cancelled in state ${job.state}`);
    this.transition(job, "cancelled");
    return job;
  }

  private checkCancelled(job: AnimationJob): boolean {
    return this.cancelled.has(job.id);
  }

  private rigInvalidDiagnostic(job: AnimationJob, detail: string, uploaded: boolean): Diagnostic {
    return {
      code: ANIM_RIG_INVALID_CODE,
      severity: "error",
      message: `Rigged character for "${job.name}" does not use an authentic ${job.rigType.toUpperCase()} rig: ${detail}`,
      hint: uploaded
        ? "The model was already uploaded (permanent Open Cloud asset) but will NOT be inserted. Regenerate on an authentic premade R6/R15 rig and create a new job."
        : "Build/pose the character on an authentic premade Roblox R6/R15 rig (exact bone names), include the requested animation clip, then create a new job. Nothing was uploaded or inserted.",
    };
  }

  /**
   * Run generation → rig validation → audit capture. Stops (without
   * throwing) in `awaiting_audit` once audit evidence exists; call
   * {@link submitAuditDecision} to insert or reject. Never throws
   * for a known job.
   */
  async runJob(id: string): Promise<AnimationJob> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown animation job "${id}".`);
    if (isTerminal(job.state) || job.state === "awaiting_audit") return job;

    // Point the rig-checking wrapper at this job's spec.
    if (this.rigCheckingSidecar) {
      this.rigCheckingSidecar.setSpec(job.rigType, job.clipName);
      this.lastInspection = undefined;
      this.lastRigInvalidDetail = undefined;
    }

    this.transition(job, "generating");
    const assetSpec: AssetJobSpec = {
      prompt:
        `Authentic Roblox ${job.rigType.toUpperCase()} rigged character animation: ${job.prompt}` +
        (job.clipName ? `; clip "${job.clipName}"` : ""),
      name: job.name,
      format: job.format,
      ...(job.studioId ? { studioId: job.studioId } : {}),
    };
    const assetJob: AssetJob = this.pipeline.createJob(assetSpec);
    job.assetJobId = assetJob.id;
    const finished = await this.pipeline.runJob(assetJob.id);
    job.generatedFile = finished.generatedFile;
    job.exportedFile = finished.exportedFile;
    job.assetRef = finished.assetRef ? { ...finished.assetRef } : undefined;
    job.diagnostics.push(...finished.diagnostics);
    this.addEvidence(job, "generating", `asset job ${finished.id}: ${finished.state}`);

    if (finished.state === "denied") {
      const diag =
        finished.diagnostics[finished.diagnostics.length - 1] ??
        this.defaultDeniedDiagnostic(job);
      return this.deny(job, diag);
    }
    if (finished.state === "cancelled" || this.checkCancelled(job)) {
      return this.cancelJob(job);
    }
    if (finished.state !== "completed") {
      // Rig failure at export time surfaces here (the wrapper threw
      // ANIM_RIG_INVALID; the pipeline wraps it in its own diagnostic).
      const rigDetail = this.rigInvalidDetailFrom(finished);
      if (rigDetail !== undefined) {
        return this.fail(job, this.rigInvalidDiagnostic(job, rigDetail, false));
      }
      const diag =
        finished.diagnostics.find((d) => d.severity === "error") ??
        finished.diagnostics[finished.diagnostics.length - 1];
      return this.fail(
        job,
        diag ?? {
          code: "ANIM_PIPELINE_FAILED",
          severity: "error",
          message: `Animation asset job for "${job.name}" failed (${finished.state}).`,
          hint: "Check the delegated asset job evidence (GET /assets/jobs/<id>), fix the cause, and create a new animation job.",
        },
      );
    }

    // --- Rig validation (injected-pipeline path; own-pipeline already
    // validated at export and recorded the inspection). ---
    this.transition(job, "validating_rig");
    let inspection = this.lastInspection;
    if (!inspection || !this.ownPipeline) {
      inspection = await this.rigInspector.inspect({
        filePath: finished.exportedFile ?? finished.generatedFile,
        raw: inspection?.raw,
      });
    }
    const validation = validateRig(job.rigType, inspection, job.clipName);
    job.rig = { ...inspection, validation };
    this.addEvidence(
      job,
      "validating_rig",
      validation.valid
        ? `authentic ${job.rigType.toUpperCase()} rig OK (${inspection.bones.length} bones, clips: ${inspection.clips.join(", ") || "(none)"})`
        : `invalid rig: missing bones [${validation.missingBones.join(", ")}], missing clips [${validation.missingClips.join(", ")}]`,
    );
    if (!validation.valid) {
      return this.fail(
        job,
        this.rigInvalidDiagnostic(
          job,
          `missing bones [${validation.missingBones.join(", ") || "none"}]; missing clips [${validation.missingClips.join(", ") || "none"}]`,
          this.ownPipeline ? false : finished.assetRef?.assetId !== undefined,
        ),
      );
    }
    if (this.checkCancelled(job)) return this.cancelJob(job);

    // --- Visual audit capture (read-class, ungated) ---
    this.transition(job, "capturing_audit");
    const captureDecision = await this.gate.decide(PLAYTEST_SCREENSHOT_TOOL, {
      jobId: job.id,
      ...(job.studioId ? { studio_id: job.studioId } : {}),
    });
    if (!captureDecision.allowed) {
      // Reads are never denied by the shared gate; defensive only.
      return this.deny(job, captureDecision.diagnostic as Diagnostic);
    }
    const frameCount = job.auditFrameCount ?? 6;
    job.attempts.auditCaptures += 1;
    let capture;
    try {
      capture = await this.auditCapture.capture({
        jobId: job.id,
        prompt: job.prompt,
        name: job.name,
        ...(job.exportedFile ? { exportedFile: job.exportedFile } : {}),
        ...(job.assetRef?.assetId ? { assetId: job.assetRef.assetId } : {}),
        ...(job.studioId ? { studioId: job.studioId } : {}),
        frameCount,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.fail(job, {
        code: "ANIM_AUDIT_CAPTURE_FAILED",
        severity: "error",
        message: `Visual audit capture for "${job.name}" failed: ${detail}. Nothing was inserted.`,
        hint: "Check Studio/sidecar reachability (GET /diagnostics, GET /blender/health), then create a new job. An animation without audit evidence is never inserted.",
      });
    }
    if (!capture.frames || capture.frames.length === 0) {
      return this.fail(job, {
        code: "ANIM_AUDIT_CAPTURE_FAILED",
        severity: "error",
        message: `Visual audit capture for "${job.name}" produced no frames. Nothing was inserted.`,
        hint: "Re-run the audit capture from Studio (screen_capture), then create a new job; empty audits never proceed to insertion.",
      });
    }
    job.audit = {
      status: "pending",
      capturedAt: this.now().toISOString(),
      frames: capture.frames,
      ...(capture.previewRef ? { previewRef: capture.previewRef } : {}),
      ...(capture.summary ? { summary: capture.summary } : {}),
    };
    this.addEvidence(
      job,
      "capturing_audit",
      `audit evidence captured (${capture.frames.length} frame(s)` +
        `${capture.previewRef ? `, preview ${capture.previewRef}` : ""}); awaiting audit decision before insertion`,
    );
    this.transition(job, "awaiting_audit", "audit presented; insertion blocked pending decision");
    return job;
  }

  private defaultDeniedDiagnostic(job: AnimationJob): Diagnostic {
    return {
      code: "ANIM_JOB_DENIED",
      severity: "error",
      message: `Animation job for "${job.name}" was denied by the approval gate.`,
      hint: "Switch approval mode to approve_edits or full_auto to permit generation/insertion writes.",
    };
  }

  private rigInvalidDetailFrom(assetJob: AssetJob): string | undefined {
    if (this.rigCheckingSidecar?.invalidDetail) return this.rigCheckingSidecar.invalidDetail;
    for (const diag of assetJob.diagnostics) {
      const idx = diag.message.indexOf(RIG_INVALID_PREFIX);
      if (idx >= 0) return diag.message.slice(idx + RIG_INVALID_PREFIX.length).trim();
    }
    for (const entry of assetJob.evidence) {
      const idx = entry.detail.indexOf(RIG_INVALID_PREFIX);
      if (idx >= 0) return entry.detail.slice(idx + RIG_INVALID_PREFIX.length).trim();
    }
    return undefined;
  }

  /**
   * Record the user's audit decision. Approve → gated insert →
   * `completed`. Reject → `audit_rejected` (terminal; the placeAsset
   * inserter is never called). Only valid from `awaiting_audit`.
   */
  async submitAuditDecision(
    id: string,
    decision: "approve" | "reject",
    reason?: string,
  ): Promise<AnimationJob> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown animation job "${id}".`);
    if (job.state !== "awaiting_audit" || !job.audit) {
      throw new Error(
        `Animation job "${id}" is ${job.state}; an audit decision is only accepted from awaiting_audit.`,
      );
    }
    job.audit.decidedAt = this.now().toISOString();
    if (reason) job.audit.decisionReason = reason;

    if (decision === "reject") {
      job.audit.status = "rejected";
      job.diagnostics.push({
        code: "ANIM_AUDIT_REJECTED",
        severity: "warn",
        message:
          `Visual audit for "${job.name}" was rejected${reason ? `: ${reason}` : ""}. ` +
          "The animation was NOT inserted into the place.",
        hint: "Revise the prompt/rig/clip spec from the audit frames and create a new job; the uploaded asset, if any, is permanent and recorded in assetRef.",
      });
      this.addEvidence(job, "awaiting_audit", `audit rejected${reason ? `: ${reason}` : ""}; insertion blocked`);
      this.transition(job, "audit_rejected", "audit rejected");
      return job;
    }

    job.audit.status = "approved";
    this.addEvidence(job, "awaiting_audit", "audit approved; proceeding to gated insertion");
    if (this.checkCancelled(job)) return this.cancelJob(job);

    const assetId = job.assetRef?.assetId;
    if (!assetId) {
      return this.fail(job, {
        code: "ANIM_INSERT_FAILED",
        severity: "error",
        message: `Audit approved for "${job.name}" but there is no uploaded asset id to insert.`,
        hint: "Check the delegated asset job (GET /assets/jobs) for the upload result, then create a new animation job if the asset never arrived.",
      });
    }
    const insertDecision = await this.gate.decide(FETCH_ASSET_GATE_TOOL, {
      assetId,
      name: job.name,
      clipName: job.clipName ?? null,
      ...(job.studioId ? { studio_id: job.studioId } : {}),
    });
    if (!insertDecision.allowed) {
      return this.deny(job, insertDecision.diagnostic as Diagnostic);
    }
    if (!this.placeAsset) {
      return this.fail(job, {
        code: "ANIM_INSERT_NOT_CONFIGURED",
        severity: "error",
        message: `Audit approved for "${job.name}" but no place inserter is configured; nothing was inserted.`,
        hint: "Mount the animation service with a placeAsset inserter (Studio fetch_asset executor) — see src/animation/README.md follow-ups — then re-run; the approved asset id is in assetRef.",
      });
    }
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
      this.addEvidence(job, "inserting", `inserted asset ${assetId} into place after audit approval`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.fail(job, {
        code: "ANIM_INSERT_FAILED",
        severity: "error",
        message: `Asset ${assetId} passed audit but could not be inserted into the place: ${detail}`,
        hint: "Insert the approved asset manually from Creator Dashboard/Studio, or fix the inserter and create a new job; the audit evidence stays on this job.",
      });
    }
    this.transition(job, "completed");
    this.addEvidence(job, "completed", `assetRef=${JSON.stringify(job.assetRef ?? {})}`);
    return job;
  }
}
