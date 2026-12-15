import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ApprovalGate, parseApprovalModeDetailed } from "../src/approvals";
import { runChatTurn, summarizeDiff, type ToolExecutor } from "../src/chatTurn";
import {
  FakeProvider,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  defaultCliRunner,
  openAiCompatibleFromEnv,
  type CliRunner,
  type FetchLike,
} from "../src/providers";

/**
 * Wave 2 BF-SEA regressions (SEA-1..11) - fakes/stubs only.
 * Renderer legs are fake-DOM (GUI-UNVERIFIED).
 */

function fullAutoGate(): ApprovalGate {
  return new ApprovalGate({ mode: "full_auto" });
}

test("SEA-1: executor isError envelope is a failure, never applied; success control unchanged", async () => {
  const provider = new FakeProvider([{ text: "go", toolCalls: [{ toolName: "script_read", args: { path: "x" } }] }]);
  const failing: ToolExecutor = async () => ({ isError: true, content: [{ type: "text", text: "WRITE FAILED in Studio" }] });
  const failed = await runChatTurn({ prompt: "p", provider, gate: fullAutoGate(), executor: failing });
  assert.equal(failed.steps[0]?.applied, false);
  assert.equal(failed.steps[0]?.diagnostic?.code, "TOOL_CALL_FAILED");
  assert.match(failed.steps[0]?.diagnostic?.message ?? "", /WRITE FAILED in Studio/);
  assert.ok(failed.diagnostics.some((d) => d.code === "TOOL_CALL_FAILED"));

  const okProvider = new FakeProvider([{ text: "go", toolCalls: [{ toolName: "script_read", args: { path: "x" } }] }]);
  const ok: ToolExecutor = async () => "applied fine";
  const succeeded = await runChatTurn({ prompt: "p", provider: okProvider, gate: fullAutoGate(), executor: ok });
  assert.equal(succeeded.steps[0]?.applied, true);
  assert.equal(succeeded.steps[0]?.diagnostic, undefined);
  assert.ok(!succeeded.diagnostics.some((d) => d.code === "TOOL_CALL_FAILED"));
});

test("SEA-3: corrupt string args refuse the turn with zero executions (counting stub)", async () => {
  let executions = 0;
  const executor: ToolExecutor = async () => { executions += 1; return "ok"; };
  const provider = new SpawnCliProvider({
    kind: "codex",
    command: "codex",
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ text: "", toolCalls: [{ toolName: "script_apply", arguments: "{\"path\":\"Server.Foo\",\"source\": broken" }] }),
      stderr: "",
    }),
  });
  const result = await runChatTurn({ prompt: "p", provider, gate: fullAutoGate(), executor });
  assert.equal(executions, 0);
  assert.equal(result.steps.length, 0);
  const diag = result.diagnostics.find((d) => d.code === "PROVIDER_TOOL_ARGS_INVALID");
  assert.ok(diag, JSON.stringify(result.diagnostics.map((d) => d.code)));
  assert.match(diag?.message ?? "", /script_apply/);
  assert.match(diag?.message ?? "", /broken/);
});

test("SEA-3: non-object args refuse with zero executions; nameless calls dropped with visible count", async () => {
  let executions = 0;
  const executor: ToolExecutor = async () => { executions += 1; return "ok"; };
  const nonObject = new SpawnCliProvider({
    kind: "codex",
    command: "codex",
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ text: "", toolCalls: [{ toolName: "script_read", args: [1, 2, 3] }] }),
      stderr: "",
    }),
  });
  const refused = await runChatTurn({ prompt: "p", provider: nonObject, gate: fullAutoGate(), executor });
  assert.equal(executions, 0);
  assert.ok(refused.diagnostics.some((d) => d.code === "PROVIDER_TOOL_ARGS_INVALID"));

  const mixed = new SpawnCliProvider({
    kind: "codex",
    command: "codex",
    runner: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        text: "",
        toolCalls: [
          { args: { path: "nameless" } },
          { toolName: "script_read", args: { path: "y" } },
        ],
      }),
      stderr: "",
    }),
  });
  const dropped = await runChatTurn({ prompt: "p", provider: mixed, gate: fullAutoGate(), executor });
  assert.equal(executions, 1);
  const dropDiag = dropped.diagnostics.find((d) => d.code === "PROVIDER_TOOL_CALL_DROPPED");
  assert.ok(dropDiag);
  assert.match(dropDiag?.message ?? "", /Dropped 1/);
});

test("SEA-2: spawn timeout names cause and deadline at probe and turn, never bare exited null", async () => {
  const timedOutRunner: CliRunner = async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true, signal: "SIGKILL" });
  const probeProvider = new SpawnCliProvider({ kind: "claude_code", command: "claude", timeoutMs: 200, runner: timedOutRunner });
  const probe = await probeProvider.probe();
  assert.equal(probe.ok, false);
  assert.equal(probe.diagnostic?.code, "PROVIDER_TIMEOUT");
  assert.match(probe.diagnostic?.message ?? "", /timed out after 200ms/);
  assert.match(probe.diagnostic?.message ?? "", /deadline 200ms/);
  assert.ok(!(probe.diagnostic?.message ?? "").includes("exited null"));

  const turnProvider = new SpawnCliProvider({ kind: "codex", command: "codex", timeoutMs: 250, runner: timedOutRunner });
  await assert.rejects(turnProvider.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }), (error: unknown) => {
    const e = error as Error;
    assert.equal((e as { code?: string }).code, "PROVIDER_TIMEOUT");
    assert.match(e.message, /timed out after 250ms/);
    assert.match(e.message, /deadline 250ms/);
    assert.ok(!e.message.includes("exited null"));
    return true;
  });

  const real = await defaultCliRunner(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], "", 150, process.env);
  assert.equal(real.timedOut, true);
  assert.equal(real.exitCode, null);
  assert.equal(real.signal, "SIGKILL");
});

test("SEA-4: non-JSON 2xx is PROVIDER_BAD_RESPONSE at probe and turn, naming endpoint and status", async () => {
  const htmlPage = String.fromCharCode(60) + "html>login page" + String.fromCharCode(60) + "/html>";
  const htmlFetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    text: async () => htmlPage,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/html" : null) },
  });
  const probeProvider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: htmlFetch });
  const probe = await probeProvider.probe();
  assert.equal(probe.ok, false);
  assert.equal(probe.diagnostic?.code, "PROVIDER_BAD_RESPONSE");
  assert.match(probe.diagnostic?.message ?? "", /\/models/);
  assert.match(probe.diagnostic?.message ?? "", /HTTP 200/);
  assert.match(probe.diagnostic?.message ?? "", /text\/html/);

  const turnFetch: FetchLike = async (url) => {
    if (url.includes("/chat/completions")) {
      return { ok: true, status: 200, text: async () => htmlPage, headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/html" : null) } };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: "m" }] }), headers: { get: () => "application/json" } };
  };
  const turnProvider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: turnFetch });
  await assert.rejects(turnProvider.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }), (error: unknown) => {
    const e = error as Error;
    assert.equal((e as { code?: string }).code, "PROVIDER_BAD_RESPONSE");
    assert.match(e.message, /\/chat\/completions/);
    assert.match(e.message, /HTTP 200/);
    return true;
  });
});

test("SEA-6: env missing model and default base URL each named at probe/startup, before any turn", async () => {
  const envProvider = openAiCompatibleFromEnv({});
  const codes = envProvider.configDiagnostics.map((d) => d.code);
  assert.ok(codes.includes("PROVIDER_BASE_URL_DEFAULTED"), codes.join(","));
  assert.ok(codes.includes("PROVIDER_NOT_CONFIGURED"), codes.join(","));
  const joined = envProvider.configDiagnostics.map((d) => d.message).join(" ");
  assert.match(joined, /MADBLOX_PROVIDER_BASE_URL/);
  assert.match(joined, /127\.0\.0\.1:11434/);
  assert.match(joined, /MADBLOX_PROVIDER_MODEL/);
  const probe = await envProvider.probe();
  assert.equal(probe.ok, false);
  assert.equal(probe.diagnostic?.code, "PROVIDER_NOT_CONFIGURED");
  assert.match(probe.diagnostic?.message ?? "", /MADBLOX_PROVIDER_MODEL/);
  assert.match(probe.diagnostic?.message ?? "", /MADBLOX_PROVIDER_BASE_URL/);

  const okFetch: FetchLike = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: "m1" }] }), headers: { get: () => "application/json" } });
  const withModel = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:11434/v1", model: "m1", fetchImpl: okFetch, baseUrlWasDefaulted: true, modelRequiredAtProbe: true });
  const probe2 = await withModel.probe();
  assert.equal(probe2.ok, true);
  assert.equal(probe2.diagnostic?.code, "PROVIDER_BASE_URL_DEFAULTED");
});

test("SEA-7: invalid approval mode diagnosed, valid modes pass, undefined is plain fallback", () => {
  const bad = parseApprovalModeDetailed("full-auto", "read_only");
  assert.equal(bad.valid, false);
  assert.equal(bad.mode, "read_only");
  assert.equal(bad.diagnostic?.code, "APPROVAL_MODE_INVALID");
  assert.match(bad.diagnostic?.message ?? "", /full-auto/);
  assert.match(bad.diagnostic?.message ?? "", /read_only, approve_edits, full_auto/);
  const good = parseApprovalModeDetailed("full_auto", "read_only");
  assert.equal(good.valid, true);
  assert.equal(good.mode, "full_auto");
  assert.equal(good.diagnostic, null);
  const unset = parseApprovalModeDetailed(undefined, "approve_edits");
  assert.equal(unset.valid, true);
  assert.equal(unset.diagnostic, null);
  assert.equal(unset.mode, "approve_edits");
  const gate = new ApprovalGate({ mode: "approve_edits" });
  if (bad.diagnostic) {
    // Main IPC/startup contract: on diagnostic the gate mode is left unchanged (no setMode call).
  } else {
    gate.setMode(bad.mode);
  }
  assert.equal(gate.mode, "approve_edits");
});

test("SEA-9: output cap truncation is a named diagnostic; real runner counts bytes past cap", async () => {
  const runner: CliRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({ text: "partial", toolCalls: [{ toolName: "script_read", args: { path: "x" } }] }),
    stderr: "",
    truncated: true,
    stdoutBytes: 300000,
    outputCap: 262144,
  });
  const provider = new SpawnCliProvider({ kind: "codex", command: "codex", runner });
  const turn = await provider.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
  const diag = (turn.diagnostics ?? []).find((d) => d.code === "PROVIDER_OUTPUT_TRUNCATED");
  assert.ok(diag);
  assert.match(diag?.message ?? "", /300000/);
  assert.match(diag?.message ?? "", /262144/);
  assert.match(diag?.message ?? "", /incomplete/);
  assert.match(diag?.message ?? "", /may be lost/);
  assert.match(turn.text, /partial/);

  const real = await defaultCliRunner(process.execPath, ["-e", "process.stdout.write('x'.repeat(300000))"], "", 10000, process.env);
  assert.equal(real.truncated, true);
  assert.ok((real.stdoutBytes ?? 0) >= 300000);
  assert.equal(real.stdout.length, 262144);
});

test("SEA-11: unrecognised edit shapes counted visibly; recognised edits unchanged", () => {
  const recognised = summarizeDiff("multi_edit", { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] });
  assert.match(recognised, /edit: a/);
  assert.match(recognised, /edit: b/);
  assert.ok(!recognised.includes("unrecognised edit entries"));

  const withStringEdit = summarizeDiff("script_apply_edits", { path: "ServerScriptService/Hello", oldText: "a", newText: "b", edits: ["STRING-EDIT"] });
  assert.match(withStringEdit, /\+ 1 unrecognised edit entries omitted/);

  const withBadPair = summarizeDiff("multi_edit", { path: "P", edits: [{ oldText: 42, newText: { nope: true } }, "x", null] });
  assert.match(withBadPair, /\+ 3 unrecognised edit entries omitted/);
});

// ---------- Fake DOM for renderer legs (GUI-UNVERIFIED) ----------
class FakeClassList {
  private set = new Set();
  constructor(private owner: FakeEl) {}
  add(c: string): void { this.set.add(c); this.owner.className = [...this.set].join(" "); }
  remove(c: string): void { this.set.delete(c); this.owner.className = [...this.set].join(" "); }
  contains(c: string): boolean { return this.set.has(c) || this.owner.className.split(" ").includes(c); }
}
class FakeEl {
  tagName: string;
  children: FakeEl[] = [];
  text = "";
  className = "";
  classList: FakeClassList;
  value = "";
  selected = false;
  disabled = false;
  hidden = false;
  tabIndex = 0;
  private listeners: { [t: string]: ((...args: never[]) => unknown)[] } = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = new FakeClassList(this);
  }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v ?? ""); this.children = []; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  replaceChildren(...children: FakeEl[]): void { this.children = children; this.text = ""; }
  setAttribute(_name: string, _v: string): void {}
  addEventListener(type: string, fn: (...args: never[]) => unknown): void {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type]!.push(fn);
  }
  async dispatch(type: string) {
    let result: unknown;
    for (const fn of this.listeners[type] ?? []) result = await fn();
    return result;
  }
}
const RENDERER_IDS = [
  "diagnostics", "bridge-status", "session-picker", "refresh-button",
  "selection-status", "tools", "explorer-tree", "explorer-refresh",
  "explorer-status", "attached-selection", "chat-prompt", "chat-send",
  "chat-status", "chat-log", "approval-mode", "approval-prompt",
  "approval-summary", "approval-approve", "approval-deny", "provider-label",
];
async function settle() {
  for (let i = 0; 3 > i; i += 1) await new Promise((r) => setTimeout(r, 0));
}
interface RendererOpts {
  snapshot?: { [key: string]: unknown };
  chatSend?: (payload: unknown) => unknown;
  explorerTree?: () => unknown;
  omitDecision?: boolean;
  onApprovalRequest?: (cb: (req: unknown) => void) => void;
}
async function makeRenderer(opts: RendererOpts) {
  const els: { [id: string]: FakeEl } = {};
  for (const id of RENDERER_IDS) els[id] = new FakeEl("div");
  els["approval-prompt"]!.hidden = true;
  const snapshot = opts.snapshot ?? { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "spawn-claude-code", providerLabel: "Claude Code", providerProbeOk: true, tools: [], toolsError: null };
  const api: { [k: string]: unknown } = {
    refresh: async () => snapshot,
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async (mode: string) => ({ ok: true, approvalMode: mode }),
    explorerTree: opts.explorerTree ?? (async () => ({ tree: [], diagnostics: [] })),
    chatSend: opts.chatSend ?? (async () => ({ providerText: "", steps: [], diagnostics: [] })),
    onApprovalRequest: opts.onApprovalRequest ?? (() => {}),
    onApprovalExpired: () => {},
  };
  if (!opts.omitDecision) api["approvalDecision"] = async () => ({ ok: true });
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => { const e2 = new FakeEl("#text"); e2.textContent = text; return e2; },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(join(__dirname, "../../renderer/app.js"), "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settle();
  return els;
}

test("SEA-5 renderer (fake-DOM): Current agent only after successful probe; otherwise unverified", async () => {
  const baseSnap = { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "spawn-claude-code", providerLabel: "Claude Code", tools: [], toolsError: null };
  const okEls = await makeRenderer({ snapshot: { ...baseSnap, providerProbeOk: true } });
  const okLabel = okEls["provider-label"]!.textContent;
  assert.ok(okLabel.startsWith("Current agent: Claude Code"), okLabel);
  const badEls = await makeRenderer({ snapshot: { ...baseSnap, providerProbeOk: false } });
  const badLabel = badEls["provider-label"]!.textContent;
  assert.ok(badLabel.startsWith("Configured agent (unverified): Claude Code"), badLabel);
  assert.ok(badLabel.includes("probe failed"), badLabel);
  const nullEls = await makeRenderer({ snapshot: { ...baseSnap, providerProbeOk: null } });
  const nullLabel = nullEls["provider-label"]!.textContent;
  assert.ok(nullLabel.startsWith("Configured agent (unverified): Claude Code"), nullLabel);
  assert.ok(nullLabel.includes("no successful probe"), nullLabel);
});

test("SEA-1 renderer (fake-DOM): failed step headline is not applied; success control is applied", async () => {
  const emDash = String.fromCharCode(8212);
  const els = await makeRenderer({
    chatSend: async () => ({
      providerText: "",
      steps: [
        { toolName: "script_apply", toolClass: "write", allowed: true, applied: false, summary: "s", diagnostic: { code: "TOOL_CALL_FAILED", severity: "error", message: "WRITE FAILED xyz", hint: "retry" } },
        { toolName: "script_read", toolClass: "read", allowed: true, applied: true, summary: "s2" },
      ],
      diagnostics: [],
    }),
  });
  els["chat-prompt"]!.value = "hello";
  await els["chat-send"]!.dispatch("click");
  await settle();
  const log = els["chat-log"]!.textContent;
  assert.ok(log.includes("failed (not applied)"), log);
  assert.ok(log.includes("WRITE FAILED xyz"), log);
  assert.ok(!log.includes("script_apply (write) " + emDash + " applied"), log);
  assert.ok(log.includes("script_read (read) " + emDash + " applied"), log);
});

test("SEA-8 renderer (fake-DOM): approval click with no decision API keeps prompt visible with error status", async () => {
  let approvalCb: ((req: unknown) => void) | null = null;
  const els = await makeRenderer({ omitDecision: true, onApprovalRequest: (cb) => { approvalCb = cb; } });
  assert.ok(approvalCb !== null);
  (approvalCb as (req: unknown) => void)({ id: "a1", toolName: "multi_edit", toolClass: "write", summary: "edit sum", timeoutMs: 30000 });
  await settle();
  assert.equal(els["approval-prompt"]!.hidden, false);
  await els["approval-approve"]!.dispatch("click");
  await settle();
  assert.equal(els["approval-prompt"]!.hidden, false);
  assert.match(els["chat-status"]!.textContent, /APPROVAL_DECISION_UNAVAILABLE/);
  assert.match(els["approval-summary"]!.textContent, /multi_edit/);
});

test("SEA-10 renderer (fake-DOM): malformed Explorer shape is distinct; genuine empty array keeps open-a-place", async () => {
  const badEls = await makeRenderer({ explorerTree: async () => ({ tree: { children: "not-an-array" }, diagnostics: [] }) });
  await badEls["explorer-refresh"]!.dispatch("click");
  await settle();
  const badStatus = badEls["explorer-status"]!.textContent;
  assert.match(badStatus, /MALFORMED_SHAPE/);
  assert.match(badStatus, /children field/);
  assert.ok(!badStatus.includes("open a place in Studio, then load again"), badStatus);
  assert.match(badEls["explorer-tree"]!.textContent, /MALFORMED_SHAPE/);

  const emptyEls = await makeRenderer({ explorerTree: async () => ({ tree: [], diagnostics: [] }) });
  await emptyEls["explorer-refresh"]!.dispatch("click");
  await settle();
  assert.match(emptyEls["explorer-status"]!.textContent, /open a place in Studio, then load again/);
});