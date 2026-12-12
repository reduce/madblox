import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BrokerNotReadyError, type StudioMcpBroker } from "./broker";
import type { Diagnostic } from "./diagnostics";
import { ApprovalGate, type ApprovalCallback, type ApprovalMode } from "./approvals";
import { summarizeDiff } from "./chatTurn";
import { classifyTool } from "./toolClassification";
import { PlaytestController } from "./playtest/session";
import { BlenderSidecar, type BlenderSidecarLike } from "./blender/sidecar";
import { AssetPipeline } from "./assets/pipeline";
import { StudioOpenCloudTransport, type OpenCloudTransport } from "./assets/openCloud";
import { MultiPlaytestController } from "./playtest/multi";
import { ProfilingController } from "./profiling/controller";
import { LiveOpsClient } from "./liveops/liveops";
import { AnimationJobService } from "./animation/job";
import {
  registerAnimationRoutes,
  type AnimationRouter,
  type AnimationRouteHandler,
} from "./animation/http";

type AnyRecord = { [key: string]: unknown };

/**
 * Loopback HTTP bridge in front of {@link StudioMcpBroker}.
 *
 * Binds to 127.0.0.1 ONLY (any other host is refused): the broker must
 * never be reachable from the network, and it handles no credentials.
 *
 * Endpoints:
 *   GET  /health          { ok, state, selectedStudioId }
 *   GET  /diagnostics     { diagnostics, state, helperPath }
 *   GET  /sessions        { sessions, selectedStudioId, diagnostics }
 *   POST /sessions/refresh  same shape, after re-listing from Studio
 *   POST /sessions/select { studioId } -> selection, or 404 diagnostic
 *   GET  /tools           { tools (with toolClass), approvalMode } or 503
 *   POST /tools/call      { name, arguments } gated+classified; 403 on deny
 *   POST /refresh         diagnostics + sessions + tools in one shot
 *   POST /playtest/start  { studioId } gated start_stop_play (403 on deny, 404 unknown studio)
 *   POST /playtest/stop   { sessionId } gated stop
 *   GET  /playtest/status ?sessionId=  playtest session(s)
 *   POST /playtest/evidence { sessionId } screenshot + console capture
 *   POST /animation/jobs  {prompt, name?, rigType?, clipName?, format?, studioId?} -> 202 {job}
 *   GET  /animation/jobs  {jobs}
 *   GET  /animation/jobs/:id  {job} (audit attached once captured; 404 unknown id)
 *   POST /animation/jobs/:id/cancel  {job}
 *   GET  /animation/jobs/:id/audit  {audit, job} (404 before capture)
 *   POST /animation/jobs/:id/audit  {decision:"approve"|"reject", reason?} -> gated insert / rejection
 *
 * Playtest start/stop are write-class and go through the SAME
 * approval gate as /tools/call (shared `gate`); evidence capture
 * is read-class. Default controller is built from the broker +
 * gate unless `options.playtest` supplies one (built over the
 * same gate).
 *
 * Failures are JSON diagnostics with 4xx/5xx statuses — never hangs:
 * broker calls carry their own timeouts and every handler is guarded.
 */

export interface BrokerHttpHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
  gate: ApprovalGate;
  /** Playtest controller backing /playtest/* (shares `gate`). */
  playtest: PlaytestController;
  /** Multi-client playtest coordinator (#9) over `playtest`. */
  multi: MultiPlaytestController;
  /** Profiling passes (#9), attached to playtest sessions when given. */
  profiling: ProfilingController;
  /** Liveops/Open Cloud analytics client (#9), write-gated. */
  liveops: LiveOpsClient;
  /** Blender sidecar + asset pipeline backing /assets/* and /blender/health. */
  blender: BlenderSidecarLike;
  assets: AssetPipeline;
  /** Animation job service backing /animation/* (#8 routes, #25 wiring). Shares gate/sidecar/openCloud above. */
  animation: AnimationJobService;
}

export interface BrokerHttpOptions {
  port?: number;
  host?: string;
  /** Shared approval gate; built from the fields below when omitted. */
  gate?: ApprovalGate;
  approvalMode?: ApprovalMode;
  approvalCallback?: ApprovalCallback;
  approvalTimeoutMs?: number;
  /** Custom asset pipeline; must share the gate above when supplied. */
  assets?: AssetPipeline;
  /** Custom Blender sidecar (tests inject a fake-stdio-backed one). */
  blender?: BlenderSidecarLike;
  /** Custom Open Cloud transport; defaults to Studio `open_cloud_invoke`. */
  openCloud?: OpenCloudTransport;
  pollIntervalMs?: number;
  maxPolls?: number;
  /** Custom playtest controller; must share the gate above. */
  playtest?: PlaytestController;
  /** Custom multi-client coordinator; must wrap the playtest controller above. */
  multi?: MultiPlaytestController;
  /** Custom profiling controller; must share the gate above. */
  profiling?: ProfilingController;
  /** Custom liveops client; must share the gate above. */
  liveops?: LiveOpsClient;
  /** Custom animation job service (#25); must share the gate above. Defaults to one built over the same blender sidecar + openCloud transport as `assets`. */
  animation?: AnimationJobService;
}

const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, "::1": true, localhost: true };
const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendErrorDiagnostic(res: ServerResponse, status: number, diagnostic: Diagnostic): void {
  sendJson(res, status, { error: diagnostic, diagnostics: [diagnostic] });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }
  return JSON.parse(text) as unknown;
}

function internalErrorDiagnostic(prefix: string, error: unknown): Diagnostic {
  return {
    code: "INTERNAL_ERROR",
    severity: "error",
    message: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
    hint: "This is a companion bug, not a Studio problem. The broker stayed up; retry or restart the companion.",
  };
}

/**
 * Place inserter shared by the asset pipeline and the animation
 * service (#25): gated `insert_asset` through the broker, falling
 * back to the selected Studio session. Exported so `main.ts` can
 * build the animation service over the exact same inserter the
 * server uses for /assets/*.
 */
export function studioInsertAsset(
  broker: StudioMcpBroker,
): (input: { assetId: string; studioId?: string }) => Promise<unknown> {
  return ({ assetId, studioId }) =>
    broker.callTool("insert_asset", {
      assetId,
      asset_id: assetId,
      ...(studioId ?? broker.registry.selectedId()
        ? { studio_id: studioId ?? broker.registry.selectedId() }
        : {}),
    });
}

export async function startBrokerHttpServer(
  broker: StudioMcpBroker,
  options: BrokerHttpOptions = {},
): Promise<BrokerHttpHandle> {
  const host = options.host ?? "127.0.0.1";
  if (LOOPBACK_HOSTS[host] !== true) {
    throw new Error(`Refusing to bind non-loopback host "${host}": the Studio MCP broker is loopback-only.`);
  }
  const requestedPort = options.port ?? 0;
  const gate =
    options.gate ??
    new ApprovalGate({
      mode: options.approvalMode ?? "read_only",
      ...(options.approvalCallback ? { approve: options.approvalCallback } : {}),
      ...(options.approvalTimeoutMs ? { timeoutMs: options.approvalTimeoutMs } : {}),
    });

  const playtest =
    options.playtest ??
    new PlaytestController({
      executor: (name, args) => broker.callTool(name, args),
      gate,
      listStudioIds: () => broker.registry.list().map((s) => s.studioId),
    });

  const multi = options.multi ?? new MultiPlaytestController(playtest);
  const profiling =
    options.profiling ??
    new ProfilingController({
      executor: (name, args) => broker.callTool(name, args),
      gate,
      playtest,
      listToolNames: async () => (await broker.listTools()).map((t) => t.name),
    });
  const liveops =
    options.liveops ??
    new LiveOpsClient({ executor: (name, args) => broker.callTool(name, args), gate });

  const blender: BlenderSidecarLike = options.blender ?? new BlenderSidecar();
  const openCloud: OpenCloudTransport =
    options.openCloud ??
    new StudioOpenCloudTransport(
      (name, args) => broker.callTool(name, args),
      () => broker.registry.selectedId() ?? undefined,
    );
  const assets: AssetPipeline =
    options.assets ??
    new AssetPipeline({
      gate,
      sidecar: blender,
      openCloud,
      placeAsset: studioInsertAsset(broker),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.maxPolls !== undefined ? { maxPolls: options.maxPolls } : {}),
    });

  // Animation (#25): reuse the SAME gate, Blender sidecar instance and
  // Open Cloud transport built above for /assets/* + /blender/health —
  // no second sidecar supervision. The service deliberately does NOT
  // reuse `assets`: AnimationJobService builds its own pipeline WITHOUT
  // a place inserter (and wraps the sidecar with its rig checker), so
  // insertion stays blocked until the visual audit is approved; its
  // `placeAsset` (same studioInsertAsset as /assets) runs only then.
  // The default audit capture is ScreenshotAuditCapture over the broker
  // executor (read-class screen_capture), like playtest evidence.
  const animation: AnimationJobService =
    options.animation ??
    new AnimationJobService({
      gate,
      sidecar: blender,
      openCloud,
      executor: (name, args) => broker.callTool(name, args),
      placeAsset: studioInsertAsset(broker),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.maxPolls !== undefined ? { maxPolls: options.maxPolls } : {}),
    });

  // Adapter: registerAnimationRoutes (#8) targets a minimal router
  // interface; compile its ":param" patterns to regexes and dispatch
  // from handle() below under the same loopback/auth posture as every
  // other route (this server only ever binds loopback hosts).
  interface AnimationRouteEntry {
    method: string;
    regex: RegExp;
    params: string[];
    handler: AnimationRouteHandler;
  }
  const animationRoutes: AnimationRouteEntry[] = [];
  const animationRouter: AnimationRouter = {
    addRoute(method, pattern, handler) {
      const params: string[] = [];
      const source = pattern
        .split("/")
        .map((segment) => {
          if (segment.startsWith(":")) {
            params.push(segment.slice(1));
            return "([^/]+)";
          }
          return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("/");
      animationRoutes.push({ method: method.toUpperCase(), regex: new RegExp(`^${source}$`), params, handler });
      return animationRouter;
    },
  };
  registerAnimationRoutes(animationRouter, animation);

  const sendAssetDiagnostic = (res: ServerResponse, diagnostic: Diagnostic): void => {
    const status =
      diagnostic.code === "ASSET_JOB_NOT_FOUND"
        ? 404
        : diagnostic.code === "ASSET_JOB_INVALID" || diagnostic.code === "ASSET_JOB_NOT_CANCELLABLE"
          ? diagnostic.code === "ASSET_JOB_INVALID" ? 400 : 409
          : diagnostic.code.startsWith("TOOL_")
            ? 403
            : 502;
    sendErrorDiagnostic(res, status, diagnostic);
  };

  const sendPlaytestDiagnostic = (res: ServerResponse, diagnostic: Diagnostic): void => {
    const status =
      diagnostic.code === "UNKNOWN_STUDIO_ID" || diagnostic.code === "PLAYTEST_SESSION_NOT_FOUND" || diagnostic.code === "MULTI_PLAYTEST_RUN_NOT_FOUND"
        ? 404
        : diagnostic.code.startsWith("TOOL_")
          ? 403
          : 502;
    sendErrorDiagnostic(res, status, diagnostic);
  };

  const sessionsBody = () => ({
    sessions: broker.registry.list(),
    selectedStudioId: broker.registry.selectedId(),
    diagnostics: broker.diagnostics(),
  });

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendErrorDiagnostic(res, 500, internalErrorDiagnostic("Request failed", error));
      } else {
        res.end();
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const route = url.pathname;

    try {
      if (method === "GET" && route === "/health") {
        sendJson(res, 200, {
          ok: true,
          state: broker.state,
          selectedStudioId: broker.registry.selectedId(),
          approvalMode: gate.mode,
        });
        return;
      }

      if (method === "GET" && route === "/diagnostics") {
        sendJson(res, 200, {
          diagnostics: broker.diagnostics(),
          state: broker.state,
          helperPath: broker.helperPath(),
        });
        return;
      }

      if (method === "GET" && route === "/sessions") {
        sendJson(res, 200, sessionsBody());
        return;
      }

      if (method === "POST" && route === "/sessions/refresh") {
        await broker.refreshSessions();
        sendJson(res, 200, sessionsBody());
        return;
      }

      if (method === "POST" && route === "/sessions/select") {
        const body = await readJsonBody(req);
        const studioId =
          body !== null && typeof body === "object"
            ? (body as Record<string, unknown>).studioId
            : undefined;
        if (typeof studioId !== "string" || studioId.length === 0) {
          sendErrorDiagnostic(res, 400, {
            code: "UNKNOWN_STUDIO_ID",
            severity: "error",
            message: "Request body must be JSON with a non-empty string \"studioId\".",
            hint: "GET /sessions to list valid studio_id values, then POST the intended one.",
          });
          return;
        }
        if (!broker.selectSession(studioId)) {
          sendErrorDiagnostic(res, 404, {
            code: "UNKNOWN_STUDIO_ID",
            severity: "error",
            message: `No open Studio session with studio_id "${studioId}".`,
            hint: "GET /sessions (or POST /sessions/refresh) to list current studio_id values; never guess an id.",
          });
          return;
        }
        sendJson(res, 200, {
          selectedStudioId: broker.registry.selectedId(),
          session: broker.registry.selected(),
          diagnostics: broker.diagnostics(),
        });
        return;
      }

      if (method === "POST" && route === "/tools/call") {
        const parsed = await readJsonBody(req);
        const direct = parsed !== null && typeof parsed === "object" ? (parsed as AnyRecord) : {};
        const paramsRaw = direct.params;
        const params = paramsRaw !== null && typeof paramsRaw === "object" ? (paramsRaw as AnyRecord) : {};
        const nameRaw = direct.name ?? direct.tool ?? params.name;
        const argsRaw = direct.arguments ?? direct.args ?? params.arguments ?? params.args ?? {};
        if (typeof nameRaw !== "string" || nameRaw.length === 0) {
          sendErrorDiagnostic(res, 400, {
            code: "INVALID_TOOL_CALL",
            severity: "error",
            message: "tools/call body must be JSON with a non-empty string tool name (name, tool, or params.name).",
            hint: "POST {\"name\": \"script_read\", \"arguments\": { ... }} to /tools/call.",
          });
          return;
        }
        const args = argsRaw !== null && typeof argsRaw === "object" && !Array.isArray(argsRaw) ? (argsRaw as AnyRecord) : {};
        const toolClass = classifyTool(nameRaw);
        const decision = await gate.decide(nameRaw, args, summarizeDiff(nameRaw, args));
        if (!decision.allowed) {
          const deniedDiag = decision.diagnostic as Diagnostic;
          sendJson(res, 403, { error: deniedDiag, diagnostics: [deniedDiag], toolClass, allowed: false });
          return;
        }
        const result = await broker.callTool(nameRaw, args);
        sendJson(res, 200, {
          result,
          toolClass,
          allowed: true,
          diagnostics: decision.diagnostic ? [decision.diagnostic] : broker.diagnostics(),
        });
        return;
      }

      if (method === "GET" && route === "/tools") {
        const force = url.searchParams.get("refresh") === "1";
        const tools = await broker.listTools(force);
        const classified = tools.map((t) => ({ ...t, toolClass: classifyTool(t.name) }));
        sendJson(res, 200, { tools: classified, approvalMode: gate.mode, diagnostics: broker.diagnostics() });
        return;
      }

      if (method === "POST" && route === "/refresh") {
        await broker.refreshSessions();
        const tools = await broker.listTools(true);
        sendJson(res, 200, {
          state: broker.state,
          helperPath: broker.helperPath(),
          diagnostics: broker.diagnostics(),
          sessions: broker.registry.list(),
          selectedStudioId: broker.registry.selectedId(),
          tools,
        });
        return;
      }

      if (method === "POST" && route === "/playtest/start") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const studioRaw = rec.studioId ?? rec.studio_id;
        const studioId =
          typeof studioRaw === "string" && studioRaw.length > 0
            ? studioRaw
            : (broker.registry.selectedId() ?? "");
        const started = await playtest.start({
          studioId,
          ...(typeof rec.scenario === "string" ? { scenario: rec.scenario } : {}),
        });
        if (!started.ok || !started.session) {
          sendPlaytestDiagnostic(res, started.diagnostic as Diagnostic);
          return;
        }
        sendJson(res, 200, { session: started.session, diagnostics: started.session.diagnostics });
        return;
      }

      if (method === "POST" && route === "/playtest/stop") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const sessionRaw = rec.sessionId ?? rec.session_id ?? rec.id;
        if (typeof sessionRaw !== "string" || sessionRaw.length === 0) {
          sendPlaytestDiagnostic(res, {
            code: "PLAYTEST_SESSION_NOT_FOUND",
            severity: "error",
            message: "POST /playtest/stop requires a non-empty sessionId.",
            hint: "GET /playtest/status lists session ids from POST /playtest/start responses.",
          });
          return;
        }
        const stopped = await playtest.stop(sessionRaw);
        if (!stopped.ok || !stopped.session) {
          sendPlaytestDiagnostic(res, stopped.diagnostic as Diagnostic);
          return;
        }
        sendJson(res, 200, { session: stopped.session, diagnostics: stopped.session.diagnostics });
        return;
      }

      if (method === "GET" && route === "/playtest/status") {
        const sessionId = url.searchParams.get("sessionId");
        if (sessionId) {
          const session = playtest.getSession(sessionId);
          if (!session) {
            sendPlaytestDiagnostic(res, {
              code: "PLAYTEST_SESSION_NOT_FOUND",
              severity: "error",
              message: `No playtest session "${sessionId}".`,
              hint: "GET /playtest/status without a sessionId lists every playtest session.",
            });
            return;
          }
          sendJson(res, 200, { session, sessions: playtest.listSessions() });
          return;
        }
        sendJson(res, 200, { session: null, sessions: playtest.listSessions() });
        return;
      }

      if (method === "POST" && route === "/playtest/evidence") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const sessionRaw = rec.sessionId ?? rec.session_id ?? rec.id;
        if (typeof sessionRaw !== "string" || sessionRaw.length === 0) {
          sendPlaytestDiagnostic(res, {
            code: "PLAYTEST_SESSION_NOT_FOUND",
            severity: "error",
            message: "POST /playtest/evidence requires a non-empty sessionId.",
            hint: "Start a playtest first (POST /playtest/start), then capture evidence from its session id.",
          });
          return;
        }
        const captured = await playtest.captureEvidence(sessionRaw, {
          ...(typeof rec.captureId === "string" ? { captureId: rec.captureId } : {}),
          ...(typeof rec.capture_id === "string" ? { captureId: rec.capture_id } : {}),
          ...(typeof rec.iteration === "number" ? { iteration: rec.iteration } : {}),
        });
        if (!captured.ok || !captured.evidence) {
          const diagnostic =
            captured.diagnostics.find((d) => d.code === "PLAYTEST_SESSION_NOT_FOUND") ??
            (captured.diagnostics[captured.diagnostics.length - 1] as Diagnostic);
          sendPlaytestDiagnostic(res, diagnostic);
          return;
        }
        sendJson(res, 200, {
          evidence: captured.evidence,
          session: captured.session,
          diagnostics: captured.diagnostics,
        });
        return;
      }


      if (method === "POST" && route === "/playtest/multi/start") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        if (!Array.isArray(rec.clients)) {
          sendErrorDiagnostic(res, 400, {
            code: "MULTI_CLIENT_INVALID",
            severity: "error",
            message: "POST /playtest/multi/start requires {clients: [{clientId, studioId}, ...]}.",
            hint: "One distinct studio_id and clientId per client; GET /sessions lists valid studio_id values.",
          });
          return;
        }
        const specs = (rec.clients as unknown[]).map((item) => {
          const s = item !== null && typeof item === "object" ? (item as AnyRecord) : {};
          return {
            clientId: typeof s.clientId === "string" ? s.clientId : "",
            studioId: typeof s.studioId === "string" ? s.studioId : typeof s.studio_id === "string" ? s.studio_id : "",
            ...(typeof s.label === "string" ? { label: s.label } : {}),
            ...(typeof s.scenario === "string" ? { scenario: s.scenario } : {}),
          };
        });
        const started = await multi.startAll(specs);
        if (!started.run) {
          const diagnostic = started.diagnostic as Diagnostic;
          sendErrorDiagnostic(res, diagnostic.code === "MULTI_CLIENT_DUPLICATE_STUDIO" ? 400 : 400, diagnostic);
          return;
        }
        sendJson(res, 200, { ok: started.ok, run: started.run, diagnostics: started.run.diagnostics });
        return;
      }

      if (method === "POST" && (route === "/playtest/multi/evidence" || route === "/playtest/multi/stop" || route === "/playtest/multi/verdict")) {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const runRaw = rec.runId ?? rec.run_id ?? rec.id;
        const runId = typeof runRaw === "string" ? runRaw : "";
        if (route === "/playtest/multi/evidence") {
          const captured = await multi.captureAll(runId);
          if (!captured.ok || !captured.run) {
            sendPlaytestDiagnostic(res, captured.diagnostic as Diagnostic);
            return;
          }
          sendJson(res, 200, { run: captured.run, diagnostics: captured.run.diagnostics });
          return;
        }
        if (route === "/playtest/multi/stop") {
          const stopped = await multi.stopAll(runId);
          if (!stopped.ok || !stopped.run) {
            sendPlaytestDiagnostic(res, stopped.diagnostic as Diagnostic);
            return;
          }
          sendJson(res, 200, { run: stopped.run, diagnostics: stopped.run.diagnostics });
          return;
        }
        const judged = multi.computeVerdict(runId, undefined, typeof rec.expectedResult === "string" ? rec.expectedResult : "");
        if ("diagnostic" in judged) {
          sendPlaytestDiagnostic(res, judged.diagnostic);
          return;
        }
        sendJson(res, 200, { verdict: judged, diagnostics: judged.diagnostics });
        return;
      }

      if (method === "GET" && route === "/playtest/multi/status") {
        const runId = url.searchParams.get("runId");
        if (runId) {
          const run = multi.getRun(runId);
          if (!run) {
            sendPlaytestDiagnostic(res, {
              code: "MULTI_PLAYTEST_RUN_NOT_FOUND",
              severity: "error",
              message: `No multi-client playtest run "${runId}".`,
              hint: "GET /playtest/multi/status without a runId lists every multi-client run.",
            });
            return;
          }
          sendJson(res, 200, { run, runs: multi.listRuns() });
          return;
        }
        sendJson(res, 200, { run: null, runs: multi.listRuns() });
        return;
      }

      if (method === "POST" && route === "/profiling/pass") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const studioRaw = rec.studioId ?? rec.studio_id;
        const studioId = typeof studioRaw === "string" && studioRaw.length > 0 ? studioRaw : (broker.registry.selectedId() ?? "");
        const pass = await profiling.runPass({
          studioId,
          ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : typeof rec.session_id === "string" ? { sessionId: rec.session_id } : {}),
        });
        if (pass.report.source === "none") {
          const diagnostic = pass.report.diagnostics.find((d) => d.code === "PROFILING_FAILED") ?? pass.diagnostic ?? pass.report.diagnostics[0];
          if (diagnostic) {
            sendErrorDiagnostic(res, 502, diagnostic);
            return;
          }
        }
        sendJson(res, 200, { report: pass.report, diagnostics: pass.report.diagnostics });
        return;
      }

      if (method === "GET" && route === "/profiling/reports") {
        const sessionId = url.searchParams.get("sessionId");
        sendJson(res, 200, { reports: profiling.listReports(sessionId ?? undefined) });
        return;
      }

      if (method === "POST" && route === "/liveops/query") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const operation = typeof rec.operation === "string" ? rec.operation : "";
        const paramsRaw = rec.params;
        const result = await liveops.query({
          operation,
          ...(paramsRaw !== null && typeof paramsRaw === "object" && !Array.isArray(paramsRaw) ? { params: paramsRaw as AnyRecord } : {}),
          ...(typeof rec.universeId === "string" || typeof rec.universeId === "number" ? { universeId: rec.universeId } : typeof rec.universe_id === "string" || typeof rec.universe_id === "number" ? { universeId: rec.universe_id } : {}),
          ...(typeof rec.question === "string" ? { question: rec.question } : {}),
        });
        if (!result.ok) {
          const diagnostic = result.diagnostics[0] as Diagnostic;
          const status = diagnostic.code === "LIVEOPS_OPERATION_UNSUPPORTED" ? 400 : diagnostic.code.startsWith("TOOL_") ? 403 : 502;
          sendJson(res, status, { ok: false, result, error: diagnostic, diagnostics: result.diagnostics, toolClass: result.toolClass });
          return;
        }
        sendJson(res, 200, { ok: true, result, diagnostics: result.diagnostics, toolClass: result.toolClass });
        return;
      }
      if (method === "GET" && route === "/blender/health") {
        const health = await blender.health();
        sendJson(res, 200, { ...health, approvalMode: gate.mode });
        return;
      }

      if (method === "POST" && route === "/assets/jobs") {
        const body = await readJsonBody(req);
        const rec = body !== null && typeof body === "object" ? (body as AnyRecord) : {};
        const promptRaw = rec.prompt ?? rec.spec;
        if (typeof promptRaw !== "string" || promptRaw.trim().length === 0) {
          sendAssetDiagnostic(res, {
            code: "ASSET_JOB_INVALID",
            severity: "error",
            message: "POST /assets/jobs requires a non-empty string \"prompt\" (or \"spec\").",
            hint: "POST {\"prompt\": \"low-poly stylised crate\", \"format\": \"glb\"} to /assets/jobs; poll GET /assets/jobs/<id> for status.",
          });
          return;
        }
        const formatRaw = rec.format;
        const format = formatRaw === "fbx" ? "fbx" : formatRaw === undefined || formatRaw === "glb" ? "glb" : null;
        if (format === null) {
          sendAssetDiagnostic(res, {
            code: "ASSET_JOB_INVALID",
            severity: "error",
            message: `Unsupported asset format ${JSON.stringify(formatRaw)}; expected "glb" or "fbx".`,
            hint: "POST {\"prompt\": \"...\", \"format\": \"glb\"} to /assets/jobs.",
          });
          return;
        }
        const job = assets.createJob({
          prompt: promptRaw,
          format,
          ...(typeof rec.name === "string" ? { name: rec.name } : {}),
          ...(typeof rec.description === "string" ? { description: rec.description } : {}),
          ...(typeof rec.studioId === "string" ? { studioId: rec.studioId } : typeof rec.studio_id === "string" ? { studioId: rec.studio_id } : {}),
        });
        // Runs in background: moderation polling can take minutes. runJob never throws.
        void assets.runJob(job.id).catch(() => undefined);
        sendJson(res, 202, { job, diagnostics: job.diagnostics });
        return;
      }

      if (method === "GET" && route === "/assets/jobs") {
        sendJson(res, 200, { jobs: assets.listJobs() });
        return;
      }

      const assetJobMatch = /^\/assets\/jobs\/([^/]+)(\/cancel)?$/.exec(route);
      if (assetJobMatch) {
        const jobId = decodeURIComponent(assetJobMatch[1] as string);
        const isCancel = assetJobMatch[2] !== undefined;
        const job = assets.getJob(jobId);
        if (!job) {
          sendAssetDiagnostic(res, {
            code: "ASSET_JOB_NOT_FOUND",
            severity: "error",
            message: `No asset job "${jobId}".`,
            hint: "GET /assets/jobs lists job ids from POST /assets/jobs responses.",
          });
          return;
        }
        if (method === "GET" && !isCancel) {
          sendJson(res, 200, { job });
          return;
        }
        if (method === "POST" && isCancel) {
          if (!assets.cancel(jobId)) {
            sendAssetDiagnostic(res, {
              code: "ASSET_JOB_NOT_CANCELLABLE",
              severity: "warn",
              message: `Asset job "${jobId}" is already ${job.state} and cannot be cancelled.`,
              hint: "GET /assets/jobs/<id> shows the terminal state and evidence.",
            });
            return;
          }
          sendJson(res, 200, { job: assets.getJob(jobId) ?? job });
          return;
        }
        sendErrorDiagnostic(res, 404, {
          code: "NOT_FOUND",
          severity: "warn",
          message: `No route for ${method} ${route}.`,
          hint: "Use GET /assets/jobs/<id> for status and POST /assets/jobs/<id>/cancel to cancel.",
        });
        return;
      }

      if (route === "/animation/jobs" || route.startsWith("/animation/jobs/")) {
        const entry = animationRoutes.find((e) => e.method === method && e.regex.test(route));
        if (!entry) {
          sendErrorDiagnostic(res, 404, {
            code: "NOT_FOUND",
            severity: "warn",
            message: "No route for " + method + " " + route + ".",
            hint: "Animation routes: POST/GET /animation/jobs, GET /animation/jobs/ID, POST /animation/jobs/ID/cancel, GET/POST /animation/jobs/ID/audit.",
          });
          return;
        }
        const matched = entry.regex.exec(route);
        const params = Object.fromEntries(
          entry.params.map((name, idx) => [
            name,
            decodeURIComponent((matched?.[idx + 1] as string) ?? ""),
          ]),
        );
        const query = Object.fromEntries(url.searchParams.entries());
        const body = method === "GET" ? {} : await readJsonBody(req);
        const response = await entry.handler({ method, path: route, params, query, body });
        sendJson(res, response.status, response.body);
        return;
      }


      sendErrorDiagnostic(res, 404, {
        code: "NOT_FOUND",
        severity: "warn",
        message: `No route for ${method} ${route}.`,
        hint: "Available: GET /health, GET /diagnostics, GET /sessions, POST /sessions/refresh, POST /sessions/select, GET /tools, POST /tools/call, POST /refresh, POST /playtest/start, POST /playtest/stop, GET /playtest/status, POST /playtest/evidence, POST/GET /animation/jobs, GET /animation/jobs/ID, POST /animation/jobs/ID/cancel, GET/POST /animation/jobs/ID/audit.",
      });
    } catch (error) {
      if (error instanceof BrokerNotReadyError) {
        sendErrorDiagnostic(res, 503, error.diagnostic);
        return;
      }
      sendErrorDiagnostic(res, 500, internalErrorDiagnostic("Request failed", error));
    }
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Broker HTTP server did not bind to a TCP port.");
  }

  return {
    server,
    host,
    port: address.port,
    url: `http://${host}:${address.port}`,
    gate,
    playtest,
    multi,
    profiling,
    liveops,
    blender,
    assets,
    animation,
    close: async () => {
      assets.cancelAll();
      for (const job of animation.listJobs()) animation.cancel(job.id);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Drop idle keep-alive sockets so close does not stall shutdown.
        server.closeIdleConnections?.();
      });
      await blender.close();
    },
  };
}
