import type { ApprovalGate } from "../approvals";
import { runChatTurn, type ChatTurnResult, type ToolExecutor } from "../chatTurn";
import type { Diagnostic } from "../diagnostics";
import type { AgentProvider } from "../providers";
import { evidenceToContextText, type PlaytestController, type PlaytestEvidence, type PlaytestSession } from "./session";

/**
 * Bounded playtest → capture → evaluate → fix → re-run loop
 * (loops/playtest-fix-loop.yaml, skill madblox-playtest-debug).
 *
 * Headless core only: each run starts play (gated), captures
 * screenshot+console evidence, stops play (gated), evaluates the
 * evidence against the expected result, and — on FAIL — runs ONE
 * fix iteration through the existing chat-turn seam
 * (`runChatTurn`: provider proposes → shared approval gate →
 * executor). The fix is applied while play is stopped, then the
 * same scenario re-runs. Nothing here edits chatTurn.ts; evidence
 * reaches the provider as prompt text.
 *
 * Verdicts are distinct by design:
 *  - `PASS`      — an evaluation passed; loop ends in success.
 *  - `EXHAUSTED` — the fix-iteration cap was spent with every run
 *                  FAIL. Handed back with all iteration evidence;
 *                  never retried silently, never conflated with a
 *                  harness error.
 *  - `ERROR`     — harness failure (start/capture/stop/executor/
 *                  unknown studio). Aborts immediately: fixing game
 *                  code cannot repair a broken harness.
 *  - `STOPPED`   — a fix iteration produced no applied change
 *                  (approval denied, provider failure, or the
 *                  provider proposed nothing). Report-and-stop.
 *
 * Cap semantics: `maxFixIterations` counts FIX attempts (default
 * 5, per loops/playtest-fix-loop.yaml `max_iterations`), so the
 * worst case is cap+1 runs. The cap in force is recorded in the
 * result and in an exhaustion diagnostic.
 */

export const DEFAULT_MAX_FIX_ITERATIONS = 5;

export type FixLoopVerdict = "PASS" | "EXHAUSTED" | "ERROR" | "STOPPED";

export interface EvidenceEvaluation {
  pass: boolean;
  /** Expected-vs-actual note, recorded as evidence. */
  actual?: string;
}

export type EvidenceEvaluator = (
  evidence: PlaytestEvidence,
  expectedResult: string,
) => EvidenceEvaluation | boolean;

const CONSOLE_ERROR_PATTERN = /(\[error\]|\berror\b|exception|traceback)/i;

/**
 * Default evaluator: PASS iff console evidence was captured and no
 * console line reports an error/exception. Deliberately crude and
 * documented as a heuristic — callers with a real criterion (a
 * balance value, a state string) should inject `evaluate`.
 */
export function evaluateEvidenceHeuristic(evidence: PlaytestEvidence): EvidenceEvaluation {
  const errorLines = evidence.consoleLines.filter((l) => CONSOLE_ERROR_PATTERN.test(l));
  if (evidence.consoleLines.length === 0) {
    return { pass: false, actual: "no console lines captured to evaluate" };
  }
  if (errorLines.length > 0) {
    return { pass: false, actual: `console error lines: ${errorLines.join(" | ")}` };
  }
  return {
    pass: true,
    actual: `console clean across ${evidence.consoleLines.length} line(s); screenshot ${evidence.captureId} captured`,
  };
}

export interface FixLoopDeps {
  controller: PlaytestController;
  gate: ApprovalGate;
  provider: AgentProvider;
  executor: ToolExecutor;
  availableTools?: string[];
}

export interface FixLoopInput {
  studioId: string;
  /** Reproduction recipe, recorded and fed to the fix prompt. */
  scenario: string;
  /** Observable acceptance result the evaluator judges against. */
  expectedResult: string;
  /** Fix-attempt cap (default {@link DEFAULT_MAX_FIX_ITERATIONS}). */
  maxFixIterations?: number;
  evaluate?: EvidenceEvaluator;
}

export interface FixLoopIteration {
  /** Run number, 1-based. */
  run: number;
  sessionId?: string;
  evidence?: PlaytestEvidence;
  verdict: "pass" | "fail" | "error";
  actual?: string;
  /** Chat turn that applied this run's fix (absent on the final run). */
  fixTurn?: ChatTurnResult;
  diagnostics: Diagnostic[];
}

export interface FixLoopResult {
  verdict: FixLoopVerdict;
  /** Fix-attempt cap in force for this run. */
  maxFixIterations: number;
  /** Fix iterations actually attempted (applied or not). */
  fixIterationsUsed: number;
  iterations: FixLoopIteration[];
  /** Last playtest session (stopped, unless a stop itself failed). */
  session?: PlaytestSession;
  diagnostics: Diagnostic[];
}

function resolveCap(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_FIX_ITERATIONS;
  return Math.max(0, Math.floor(value));
}

function buildFixPrompt(input: FixLoopInput, evidence: PlaytestEvidence): string {
  return [
    "A playtest failed. Diagnose the smallest cause from the captured evidence and propose the minimal fix as tool calls.",
    `Scenario: ${input.scenario}`,
    `Expected result: ${input.expectedResult}`,
    evidenceToContextText(evidence),
    "Propose only the fix (for example a script edit). Do not start or stop play; the loop re-runs the scenario itself.",
  ].join("\n");
}

/** A fix counts as applied iff some step ran without an error diagnostic. */
function appliedStepCount(turn: ChatTurnResult): number {
  return turn.steps.filter((s) => s.allowed && !s.diagnostic).length;
}

/**
 * Run the bounded fix loop. Never throws for harness/provider/tool
 * failures — those land in the verdict + diagnostics (see header).
 */
export async function runPlaytestFixLoop(
  deps: FixLoopDeps,
  input: FixLoopInput,
): Promise<FixLoopResult> {
  const cap = resolveCap(input.maxFixIterations);
  const evaluate: EvidenceEvaluator = input.evaluate ?? evaluateEvidenceHeuristic;
  const iterations: FixLoopIteration[] = [];
  const diagnostics: Diagnostic[] = [];
  let fixIterationsUsed = 0;
  let lastSession: PlaytestSession | undefined;

  const finish = (verdict: FixLoopVerdict): FixLoopResult => ({
    verdict,
    maxFixIterations: cap,
    fixIterationsUsed,
    iterations,
    ...(lastSession ? { session: lastSession } : {}),
    diagnostics,
  });

  for (let run = 1; ; run += 1) {
    const started = await deps.controller.start({
      studioId: input.studioId,
      scenario: input.scenario,
    });
    if (!started.ok || !started.session) {
      const diagnostic = started.diagnostic as Diagnostic;
      diagnostics.push(diagnostic);
      iterations.push({ run, verdict: "error", diagnostics: [diagnostic] });
      return finish("ERROR");
    }
    const session = started.session;
    lastSession = session;

    const captured = await deps.controller.captureEvidence(session.id, { iteration: run });
    if (!captured.ok || !captured.evidence) {
      diagnostics.push(...captured.diagnostics);
      iterations.push({
        run,
        sessionId: session.id,
        verdict: "error",
        diagnostics: captured.diagnostics,
      });
      await deps.controller.stop(session.id);
      return finish("ERROR");
    }
    const evidence = captured.evidence;
    const iterationDiagnostics: Diagnostic[] = [...captured.diagnostics];

    const stopped = await deps.controller.stop(session.id);
    if (!stopped.ok) {
      const diagnostic = stopped.diagnostic as Diagnostic;
      diagnostics.push(diagnostic);
      iterationDiagnostics.push(diagnostic);
      iterations.push({
        run,
        sessionId: session.id,
        evidence,
        verdict: "error",
        diagnostics: iterationDiagnostics,
      });
      return finish("ERROR");
    }

    const raw = evaluate(evidence, input.expectedResult);
    const evaluation: EvidenceEvaluation =
      typeof raw === "boolean" ? { pass: raw } : raw;
    const record: FixLoopIteration = {
      run,
      sessionId: session.id,
      evidence,
      verdict: evaluation.pass ? "pass" : "fail",
      ...(evaluation.actual ? { actual: evaluation.actual } : {}),
      diagnostics: iterationDiagnostics,
    };
    iterations.push(record);

    if (evaluation.pass) return finish("PASS");

    if (fixIterationsUsed >= cap) {
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_FIX_LOOP_EXHAUSTED",
        severity: "error",
        message:
          `Playtest still failing after ${fixIterationsUsed} fix iteration(s) ` +
          `(cap ${cap}): expected "${input.expectedResult}".`,
        hint: "Hand every iteration's evidence back to a human; do not widen scope or loop further without a new decision.",
      };
      diagnostics.push(diagnostic);
      return finish("EXHAUSTED");
    }

    const turn = await runChatTurn({
      prompt: buildFixPrompt(input, evidence),
      provider: deps.provider,
      gate: deps.gate,
      executor: deps.executor,
      studioId: input.studioId,
      ...(deps.availableTools ? { availableTools: deps.availableTools } : {}),
    });
    record.fixTurn = turn;
    fixIterationsUsed += 1;
    diagnostics.push(...turn.diagnostics);
    if (appliedStepCount(turn) === 0) {
      const diagnostic: Diagnostic = {
        code: "PLAYTEST_FIX_NOT_APPLIED",
        severity: "error",
        message:
          `Fix iteration ${fixIterationsUsed} applied no change ` +
          `(provider/approval stopped it). See the turn diagnostics.`,
        hint: "Approve the fix in approve_edits mode, configure a working provider, or diagnose read-only and report.",
      };
      diagnostics.push(diagnostic);
      record.diagnostics.push(diagnostic);
      return finish("STOPPED");
    }
    // else: loop — re-run the same scenario against fresh evidence.
  }
}

