import type { Diagnostic } from "../diagnostics";
import { evaluateEvidenceHeuristic, type EvidenceEvaluation, type EvidenceEvaluator } from "./fixLoop";
import type { PlaytestController, PlaytestEvidence, PlaytestSession } from "./session";

/**
 * Multi-client playtest (issue #9): N concurrent single-client
 * playtest sessions, one per distinct studio_id target, coordinated
 * by this wrapper around the existing single-client
 * PlaytestController (issue #4 behaviour unchanged).
 *
 * Separation guarantees:
 *  - Each client spec carries its own clientId (label) and studioId
 *    target; duplicate clientIds or duplicate studioIds are refused
 *    up front (one running play session per studio_id is the
 *    single-client invariant, preserved here).
 *  - Evidence arrays are per client: captureAll appends each
 *    client's evidence only to that client's record (backed by its
 *    own PlaytestSession).
 *  - One client's start/capture/stop failure never discards another
 *    client's session or evidence: phases run concurrently but
 *    results are collected per client, failures become per-client
 *    diagnostics.
 *
 * Aggregate verdict math (computeVerdict):
 *  - per client: PASS/FAIL from the evaluator over its latest
 *    evidence (default: evaluateEvidenceHeuristic, the #4 heuristic);
 *    ERROR when the client has no session or no captured evidence
 *    (harness failure, not a game verdict).
 *  - aggregate: ERROR if any client errored, else FAIL if any
 *    client failed, else PASS. Counts are always reported so the
 *    precedence loses no information.
 */

export interface MultiClientSpec {
  /** Distinct caller label, e.g. "host", "guest-2". */
  clientId: string;
  /** Distinct per-client Studio target. */
  studioId: string;
  label?: string;
  scenario?: string;
}

export type MultiClientStatus = "running" | "stopped" | "failed";

export interface MultiClientRun {
  clientId: string;
  studioId: string;
  label?: string;
  scenario?: string;
  sessionId?: string;
  status: MultiClientStatus;
  /** This client's evidence only, in capture order. */
  evidence: PlaytestEvidence[];
  evaluation?: EvidenceEvaluation;
  diagnostics: Diagnostic[];
}

export interface MultiPlaytestRun {
  id: string;
  startedAt: string;
  clients: MultiClientRun[];
  status: "running" | "stopped" | "mixed";
  diagnostics: Diagnostic[];
}

export interface MultiStartResult {
  ok: boolean;
  run?: MultiPlaytestRun;
  diagnostic?: Diagnostic;
}

export type MultiClientVerdict = "pass" | "fail" | "error";
export type MultiVerdict = "PASS" | "FAIL" | "ERROR";

export interface MultiVerdictResult {
  runId: string;
  verdict: MultiVerdict;
  total: number;
  passed: number;
  failed: number;
  errored: number;
  perClient: {
    clientId: string;
    studioId: string;
    sessionId?: string;
    verdict: MultiClientVerdict;
    actual?: string;
    evidenceCount: number;
  }[];
  /** Prompt-ready text block (multiVerdictToContextText). */
  text: string;
  diagnostics: Diagnostic[];
}

/** Prompt-ready aggregate block for attaching to a chat prompt. */
export function multiVerdictToContextText(result: MultiVerdictResult): string {
  const lines = [
    `Multi-client playtest verdict ${result.verdict} (run ${result.runId}): ${result.passed}/${result.total} passed, ${result.failed} failed, ${result.errored} errored.`,
  ];
  for (const c of result.perClient) {
    lines.push(`- ${c.clientId} (studio_id ${c.studioId}${c.sessionId ? `, session ${c.sessionId}` : ""}): ${c.verdict}, ${c.evidenceCount} evidence capture(s)${c.actual ? ` — ${c.actual}` : ""}`);
  }
  return lines.join("\n");
}

export class MultiPlaytestController {
  private readonly controller: PlaytestController;
  private readonly runs: Map<string, MultiPlaytestRun> = new Map();
  private seq = 0;

  constructor(controller: PlaytestController) {
    this.controller = controller;
  }

  getRun(runId: string): MultiPlaytestRun | undefined {
    return this.runs.get(runId);
  }

  listRuns(): MultiPlaytestRun[] {
    return [...this.runs.values()];
  }

  private runNotFound(runId: string): Diagnostic {
    return {
      code: "MULTI_PLAYTEST_RUN_NOT_FOUND",
      severity: "error",
      message: `No multi-client playtest run "${runId}".`,
      hint: "GET /playtest/multi/status lists run ids from POST /playtest/multi/start responses.",
    };
  }

  private validateSpecs(specs: MultiClientSpec[]): Diagnostic | null {
    if (!Array.isArray(specs) || specs.length === 0) {
      return {
        code: "MULTI_CLIENT_INVALID",
        severity: "error",
        message: "Multi-client playtest requires at least one client spec.",
        hint: "POST /playtest/multi/start with {clients: [{clientId, studioId}, ...]} — one distinct studio_id per client.",
      };
    }
    const clientIds = new Set
();
    const studioIds = new Set();
    for (const spec of specs) {
      if (!spec || typeof spec.clientId !== "string" || spec.clientId.length === 0 || typeof spec.studioId !== "string" || spec.studioId.length === 0) {
        return {
          code: "MULTI_CLIENT_INVALID",
          severity: "error",
          message: "Every client spec needs a non-empty clientId and studioId.",
          hint: "Use distinct clientId labels and distinct studio_id targets (GET /sessions lists valid studio_id values).",
        };
      }
      if (clientIds.has(spec.clientId)) {
        return {
          code: "MULTI_CLIENT_INVALID",
          severity: "error",
          message: `Duplicate clientId "${spec.clientId}" in multi-client specs.`,
          hint: "Each simulated client needs its own distinct clientId label.",
        };
      }
      if (studioIds.has(spec.studioId)) {
        return {
          code: "MULTI_CLIENT_DUPLICATE_STUDIO",
          severity: "error",
          message: `Duplicate studio_id "${spec.studioId}" in multi-client specs.`,
          hint: "One running play session per studio_id; give each client a distinct Studio target (open another Studio window) or run clients sequentially.",
        };
      }
      clientIds.add(spec.clientId);
      studioIds.add(spec.studioId);
    }
    return null;
  }

  /**
   * Start every client concurrently. A failed client start is kept
   * on the run as a failed client with its diagnostic; other
   * clients still start. `ok` is true when at least one client is
   * running.
   */
  async startAll(specs: MultiClientSpec[]): Promise<MultiStartResult> {
    const invalid = this.validateSpecs(specs);
    if (invalid) return { ok: false, diagnostic: invalid };
    this.seq += 1;
    const runId = `multi-${this.seq}`;
    const clients: MultiClientRun[] = await Promise.all(
      specs.map(async (spec) => {
        const started = await this.controller.start({
          studioId: spec.studioId,
          ...(spec.scenario ? { scenario: spec.scenario } : {}),
        });
        const diagnostics: Diagnostic[] = started.diagnostic ? [started.diagnostic] : [];
        return {
          clientId: spec.clientId,
          studioId: spec.studioId,
          ...(spec.label ? { label: spec.label } : {}),
          ...(spec.scenario ? { scenario: spec.scenario } : {}),
          ...(started.session?.id ? { sessionId: started.session.id } : {}),
          status: started.ok && started.session?.status === "running" ? "running" : "failed",
          evidence: [],
          diagnostics,
        } as MultiClientRun;
      }),
    );
    const run: MultiPlaytestRun = {
      id: runId,
      startedAt: new Date().toISOString(),
      clients,
      status: clients.some((c) => c.status === "running") ? "running" : "stopped",
      diagnostics: clients.flatMap((c) => c.diagnostics),
    };
    this.runs.set(runId, run);
    return { ok: clients.some((c) => c.status === "running"), run };
  }

  /**
   * Capture evidence from every running client concurrently. Each
   * client's evidence lands only on its own record; a capture
   * failure is a per-client diagnostic and loses nothing else.
   */
  async captureAll(runId: string): Promise<{ ok: boolean; run?: MultiPlaytestRun; diagnostic?: Diagnostic }> {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, diagnostic: this.runNotFound(runId) };
    await Promise.all(
      run.clients.map(async (client) => {
        if (!client.sessionId || client.status !== "running") {
          client.diagnostics.push({
            code: "MULTI_CLIENT_NOT_RUNNING",
            severity: "warn",
            message: `Client ${client.clientId} is not running (status ${client.status}); no evidence captured for it.`,
            hint: "Start the run (POST /playtest/multi/start) and capture while clients are running.",
          });
          return;
        }
        const captured = await this.controller.captureEvidence(client.sessionId);
        client.diagnostics.push(...captured.diagnostics);
        if (captured.ok && captured.evidence) client.evidence.push(captured.evidence);
      }),
    );
    return { ok: true, run };
  }

  /** Stop every running client; failures stay per-client. */
  async stopAll(runId: string): Promise<{ ok: boolean; run?: MultiPlaytestRun; diagnostic?: Diagnostic }> {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, diagnostic: this.runNotFound(runId) };
    await Promise.all(
      run.clients.map(async (client) => {
        if (!client.sessionId || client.status !== "running") return;
        const stopped = await this.controller.stop(client.sessionId);
        if (stopped.diagnostic) client.diagnostics.push(stopped.diagnostic);
        if (stopped.ok) client.status = "stopped";
      }),
    );
    run.status = this.refreshRunStatus(run);
    return { ok: true, run };
  }

  private refreshRunStatus(run: MultiPlaytestRun): MultiPlaytestRun["status"] {
    const anyRunning = run.clients.some((c) => c.status === "running");
    const anyStopped = run.clients.some((c) => c.status === "stopped");
    return anyRunning && anyStopped ? "mixed" : anyRunning ? "running" : "stopped";
  }

  /**
   * Aggregate verdict over each client's latest evidence.
   * ERROR (harness) beats FAIL beats PASS; counts always reported.
   */
  computeVerdict(runId: string, evaluate?: EvidenceEvaluator, expectedResult = ""): MultiVerdictResult | { diagnostic: Diagnostic } {
    const run = this.runs.get(runId);
    if (!run) return { diagnostic: this.runNotFound(runId) };
    const perClient = run.clients.map((client) => {
      const latest = client.evidence[client.evidence.length - 1];
      if (!client.sessionId || !latest) {
        return {
          clientId: client.clientId, studioId: client.studioId,
          ...(client.sessionId ? { sessionId: client.sessionId } : {}),
          verdict: "error" as MultiClientVerdict,
          actual: "no evidence captured for this client",
          evidenceCount: client.evidence.length,
        };
      }
      const judged = evaluate ? evaluate(latest, expectedResult) : evaluateEvidenceHeuristic(latest);
      const evaluation: EvidenceEvaluation = typeof judged === "boolean" ? { pass: judged } : judged;
      client.evaluation = evaluation;
      return {
        clientId: client.clientId, studioId: client.studioId, sessionId: client.sessionId,
        verdict: (evaluation.pass ? "pass" : "fail") as MultiClientVerdict,
        ...(evaluation.actual ? { actual: evaluation.actual } : {}),
        evidenceCount: client.evidence.length,
      };
    });
    const passed = perClient.filter((c) => c.verdict === "pass").length;
    const failed = perClient.filter((c) => c.verdict === "fail").length;
    const errored = perClient.filter((c) => c.verdict === "error").length;
    const verdict: MultiVerdict = errored > 0 ? "ERROR" : failed > 0 ? "FAIL" : "PASS";
    const result: MultiVerdictResult = {
      runId, verdict, total: perClient.length, passed, failed, errored,
      perClient, text: "", diagnostics: [...run.diagnostics],
    };
    result.text = multiVerdictToContextText(result);
    return result;
  }
}

export interface RunMultiPlaytestInput {
  clients: MultiClientSpec[];
  expectedResult?: string;
  evaluate?: EvidenceEvaluator;
}

/**
 * Convenience orchestration: start all → capture all → verdict →
 * stop all. Per-client evidence and diagnostics survive every
 * phase, including other clients' failures.
 */
export async function runMultiPlaytest(
  multi: MultiPlaytestController,
  input: RunMultiPlaytestInput,
): Promise<{ run?: MultiPlaytestRun; verdict?: MultiVerdictResult; diagnostic?: Diagnostic }> {
  const started = await multi.startAll(input.clients);
  if (!started.run) return { diagnostic: started.diagnostic as Diagnostic };
  const run = started.run;
  await multi.captureAll(run.id);
  const judged = multi.computeVerdict(run.id, input.evaluate, input.expectedResult ?? "");
  await multi.stopAll(run.id);
  return {
    run,
    ...("diagnostic" in judged ? { diagnostic: judged.diagnostic } : { verdict: judged }),
  };
}
