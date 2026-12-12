import type { Diagnostic } from "../diagnostics";
import type { AnimationJobService } from "./job";
import type { RigType } from "./rig";

/**
 * HTTP route factory for the animation slice (issue #8).
 *
 * Registration-style factory over a minimal router interface defined
 * here, so the slice can be implemented and tested WITHOUT editing
 * the shared `httpServer.ts` (owned by parallel slice #9). Mounting
 * is a named follow-up: adapt the companion's IncomingMessage
 * handling to this router interface and call
 * {@link registerAnimationRoutes} from `startBrokerHttpServer`.
 *
 * Routes (loopback-only once mounted, like every companion route):
 *   POST /animation/jobs                 {prompt, name?, rigType?,
 *                                         clipName?, format?, studioId?,
 *                                         auditFrameCount?} -> 202 {job}
 *   GET  /animation/jobs                 -> {jobs}
 *   GET  /animation/jobs/:id             -> {job} (audit attached once captured)
 *   POST /animation/jobs/:id/cancel      -> {job}
 *   GET  /animation/jobs/:id/audit       -> {audit, job} (404 before capture)
 *   POST /animation/jobs/:id/audit       {decision:"approve"|"reject", reason?}
 *                                        -> {job} after gated insert / rejection
 *
 * `POST /animation/jobs` starts the job in the background (202);
 * clients poll GET until `awaiting_audit`, review the audit frames,
 * then POST the decision. Failures are JSON diagnostics with
 * 4xx/5xx statuses — never hangs.
 */

export interface AnimationHttpRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
}

export interface AnimationHttpResponse {
  status: number;
  body: unknown;
}

export type AnimationRouteHandler = (
  request: AnimationHttpRequest,
) => Promise<AnimationHttpResponse>;

/** Minimal router surface the factory needs (fakeable in tests). */
export interface AnimationRouter {
  addRoute(method: string, pattern: string, handler: AnimationRouteHandler): unknown;
}

type AnyRecord = Record<string, unknown>;

function asRecord(body: unknown): AnyRecord {
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? (body as AnyRecord)
    : {};
}

function diagnosticResponse(status: number, diagnostic: Diagnostic): AnimationHttpResponse {
  return { status, body: { error: diagnostic, diagnostics: [diagnostic] } };
}

function jobNotFound(id: string): AnimationHttpResponse {
  return diagnosticResponse(404, {
    code: "ANIM_JOB_NOT_FOUND",
    severity: "error",
    message: `No animation job "${id}".`,
    hint: "GET /animation/jobs lists job ids from POST /animation/jobs responses.",
  });
}

/**
 * Build the animation route handlers bound to `service` and register
 * them on `router`. Returns the router for chaining.
 */
export function registerAnimationRoutes(
  router: AnimationRouter,
  service: AnimationJobService,
): AnimationRouter {
  router.addRoute("POST", "/animation/jobs", async (request) => {
    const rec = asRecord(request.body);
    const promptRaw = rec.prompt ?? rec.spec;
    if (typeof promptRaw !== "string" || promptRaw.trim().length === 0) {
      return diagnosticResponse(400, {
        code: "ANIM_JOB_INVALID",
        severity: "error",
        message: "POST /animation/jobs requires a non-empty string \"prompt\" (or \"spec\").",
        hint: "POST {\"prompt\": \"idle wave\", \"rigType\": \"r6\", \"clipName\": \"Wave\"} to /animation/jobs; poll GET /animation/jobs/<id> for status and audit evidence.",
      });
    }
    const rigRaw = rec.rigType ?? rec.rig_type;
    if (rigRaw !== undefined && rigRaw !== "r6" && rigRaw !== "r15") {
      return diagnosticResponse(400, {
        code: "ANIM_JOB_INVALID",
        severity: "error",
        message: `Unsupported rigType ${JSON.stringify(rigRaw)}; expected "r6" or "r15".`,
        hint: "POST {\"prompt\": \"...\", \"rigType\": \"r6\"} to /animation/jobs.",
      });
    }
    const formatRaw = rec.format;
    if (formatRaw !== undefined && formatRaw !== "glb" && formatRaw !== "fbx") {
      return diagnosticResponse(400, {
        code: "ANIM_JOB_INVALID",
        severity: "error",
        message: `Unsupported format ${JSON.stringify(formatRaw)}; expected "glb" or "fbx".`,
        hint: "POST {\"prompt\": \"...\", \"format\": \"fbx\"} to /animation/jobs.",
      });
    }
    const job = service.createJob({
      prompt: promptRaw,
      rigType: (rigRaw as RigType | undefined) ?? "r6",
      format: (formatRaw as "glb" | "fbx" | undefined) ?? "fbx",
      ...(typeof rec.name === "string" ? { name: rec.name } : {}),
      ...(typeof rec.clipName === "string" ? { clipName: rec.clipName } : {}),
      ...(typeof rec.studioId === "string"
        ? { studioId: rec.studioId }
        : typeof rec.studio_id === "string"
          ? { studioId: rec.studio_id }
          : {}),
      ...(typeof rec.auditFrameCount === "number" && Number.isFinite(rec.auditFrameCount)
        ? { auditFrameCount: Math.max(1, Math.floor(rec.auditFrameCount)) }
        : {}),
    });
    // Runs generation+audit in background; submitAuditDecision drives
    // the gated insert after the user reviews the audit (#8).
    void service.runJob(job.id).catch(() => undefined);
    return { status: 202, body: { job, diagnostics: job.diagnostics } };
  });

  router.addRoute("GET", "/animation/jobs", async () => ({
    status: 200,
    body: { jobs: service.listJobs() },
  }));

  router.addRoute("GET", "/animation/jobs/:id/audit", async (request) => {
    const job = service.getJob(request.params.id as string);
    if (!job) return jobNotFound(request.params.id as string);
    if (!job.audit) {
      return diagnosticResponse(404, {
        code: "ANIM_AUDIT_NOT_AVAILABLE",
        severity: "warn",
        message: `Animation job "${job.id}" has no audit evidence yet (state ${job.state}).`,
        hint: "Poll GET /animation/jobs/<id> until state is awaiting_audit; audit frames are attached to the job then.",
      });
    }
    return { status: 200, body: { audit: job.audit, job } };
  });

  router.addRoute("POST", "/animation/jobs/:id/audit", async (request) => {
    const rec = asRecord(request.body);
    const decisionRaw = rec.decision;
    if (decisionRaw !== "approve" && decisionRaw !== "reject") {
      return diagnosticResponse(400, {
        code: "ANIM_AUDIT_DECISION_INVALID",
        severity: "error",
        message: "POST /animation/jobs/:id/audit requires {\"decision\": \"approve\" | \"reject\"}.",
        hint: "Review GET /animation/jobs/<id>/audit frames first, then POST the decision.",
      });
    }
    const job = service.getJob(request.params.id as string);
    if (!job) return jobNotFound(request.params.id as string);
    try {
      const decided = await service.submitAuditDecision(
        job.id,
        decisionRaw,
        typeof rec.reason === "string" ? rec.reason : undefined,
      );
      const status = decided.state === "denied" ? 403 : decided.state === "completed" || decided.state === "audit_rejected" ? 200 : 502;
      return { status, body: { job: decided, diagnostics: decided.diagnostics } };
    } catch (error) {
      return diagnosticResponse(409, {
        code: "ANIM_AUDIT_DECISION_INVALID",
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
        hint: "POST /animation/jobs/:id/audit only accepts a decision while the job is awaiting_audit.",
      });
    }
  });

  router.addRoute("POST", "/animation/jobs/:id/cancel", async (request) => {
    const job = service.getJob(request.params.id as string);
    if (!job) return jobNotFound(request.params.id as string);
    if (!service.cancel(job.id)) {
      return diagnosticResponse(409, {
        code: "ANIM_JOB_NOT_CANCELLABLE",
        severity: "warn",
        message: `Animation job "${job.id}" is already ${job.state} and cannot be cancelled.`,
        hint: "GET /animation/jobs/<id> shows the terminal state and evidence.",
      });
    }
    return { status: 200, body: { job: service.getJob(job.id) ?? job } };
  });

  router.addRoute("GET", "/animation/jobs/:id", async (request) => {
    const job = service.getJob(request.params.id as string);
    if (!job) return jobNotFound(request.params.id as string);
    return { status: 200, body: { job } };
  });

  return router;
}
