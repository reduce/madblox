import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { runChatTurn, type ToolExecutor } from "../src/chatTurn";
import { FakeProvider, SpawnCliProvider, type CliRunner, type AgentProvider } from "../src/providers";

/**
 * Wave 2 BF-BC regressions (BC-1/2/3) — fake fixtures only, no live CLIs
 * and no billable turns. Renderer leg is fake-DOM only (GUI-UNVERIFIED).
 */

const BAD = "bad\u202eGNINWORHS\u2066x\u0007";
const BAD_CHARS = /[\u202e\u2066\u0007]/;

function twoWritesProvider(): FakeProvider {
  return new FakeProvider([{
    text: "two edits",
    toolCalls: [
      { toolName: "multi_edit", args: { path: "ServerScript", edits: [{ oldText: "a", newText: "b" }] } },
      { toolName: "multi_edit", args: { path: "ServerScript", edits: [{ oldText: "b", newText: "c" }] } },
    ],
  }]);
}

test("BC-1: two sequential same-target writes in one turn both apply", async () => {
  const calls: string[] = [];
  const executor: ToolExecutor = async (name, args) => {
    calls.push(name);
    return `applied ${String(args.path)}`;
  };
  const result = await runChatTurn({
    prompt: "p", selection: [], provider: twoWritesProvider(),
    gate: new ApprovalGate({ mode: "full_auto" }), executor,
  });
  assert.equal(calls.length, 2, JSON.stringify(result.steps));
  assert.deepEqual(result.steps.map((s) => s.allowed), [true, true]);
  assert.ok(!result.diagnostics.some((d) => d.code === "TOOL_STALE_GENERATION"), JSON.stringify(result.diagnostics));
});

test("BC-1 control: external generation bump between writes still refused TOOL_STALE_GENERATION", async () => {
  const gate = new ApprovalGate({ mode: "full_auto" });
  const calls: string[] = [];
  const executor: ToolExecutor = async (name, args) => {
    calls.push(name);
    if (calls.length === 1) gate.bumpGeneration(name, args); // external edit lands during/after first apply
    return "applied";
  };
  const result = await runChatTurn({
    prompt: "p", selection: [], provider: twoWritesProvider(), gate, executor,
  });
  assert.equal(calls.length, 1, "second write must not execute");
  assert.deepEqual(result.steps.map((s) => s.allowed), [true, false]);
  assert.ok(result.diagnostics.some((d) => d.code === "TOOL_STALE_GENERATION"), JSON.stringify(result.diagnostics));
});

test("BC-1 control: two different-target writes both apply", async () => {
  const provider = new FakeProvider([{
    text: "t",
    toolCalls: [
      { toolName: "multi_edit", args: { path: "A", edits: [] } },
      { toolName: "multi_edit", args: { path: "B", edits: [] } },
    ],
  }]);
  const calls: string[] = [];
  const executor: ToolExecutor = async (name) => { calls.push(name); return "applied"; };
  const result = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "full_auto" }), executor,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(result.steps.map((s) => s.allowed), [true, true]);
});
interface ProbeCall { args: string[]; stdin: string; timeoutMs: number }
function recordingRunner(behavior: (args: string[]) => { exitCode: number; stdout: string; stderr: string }): { runner: CliRunner; calls: ProbeCall[] } {
  const calls: ProbeCall[] = [];
  const runner: CliRunner = async (_command, args, stdin, timeoutMs) => {
    calls.push({ args: [...args], stdin, timeoutMs });
    return behavior(args);
  };
  return { runner, calls };
}

test("BC-2: claude probe uses --version + auth status only, bounded, never a turn", async () => {
  const { runner, calls } = recordingRunner(() => ({ exitCode: 0, stdout: "claude 1.0\n", stderr: "" }));
  const probe = await new SpawnCliProvider({ kind: "claude_code", runner }).probe();
  assert.equal(probe.ok, true, probe.message);
  assert.deepEqual(calls.map((c) => c.args), [["--version"], ["auth", "status"]]);
  assert.ok(calls.every((c) => c.timeoutMs <= 15000 && c.timeoutMs > 0));
  assert.equal(calls[1]!.stdin, "");
  assert.ok(!calls.some((c) => c.args.includes("-p") || c.args.includes("exec")));
});

test("BC-2: codex probe uses login status; signed-out/other/missing codes preserved", async () => {
  const signedOutRec = recordingRunner((args) => args.includes("--version")
    ? { exitCode: 0, stdout: "codex 1.0\n", stderr: "" }
    : { exitCode: 1, stdout: "", stderr: "Not logged in. 401 sign in first" });
  const signedOut = await new SpawnCliProvider({ kind: "codex", runner: signedOutRec.runner }).probe();
  assert.deepEqual(signedOutRec.calls.map((c) => c.args), [["--version"], ["login", "status"]]);
  assert.equal(signedOut.ok, false);
  assert.equal(signedOut.diagnostic?.code, "PROVIDER_SIGNED_OUT");
  assert.match(signedOut.diagnostic?.hint ?? "", /sign in/i);

  const otherRec = recordingRunner((args) => args.includes("--version")
    ? { exitCode: 0, stdout: "codex 1.0\n", stderr: "" }
    : { exitCode: 1, stdout: "", stderr: "network unreachable 503" });
  const other = await new SpawnCliProvider({ kind: "codex", runner: otherRec.runner }).probe();
  assert.equal(other.ok, false);
  assert.equal(other.diagnostic?.code, "PROVIDER_PROBE_FAILED");

  const missingRunner: CliRunner = async () => { throw new Error("ENOENT spawn codex"); };
  const missing = await new SpawnCliProvider({ kind: "codex", runner: missingRunner }).probe();
  assert.equal(missing.ok, false);
  assert.equal(missing.diagnostic?.code, "PROVIDER_NOT_FOUND");
});

test("BC-2: unavailable auth subcommand falls back distinctly, never a model turn", async () => {
  const { runner, calls } = recordingRunner((args) => args.includes("--version")
    ? { exitCode: 0, stdout: "claude 0.9\n", stderr: "" }
    : { exitCode: 2, stdout: "", stderr: "error: unknown command 'auth'" });
  const probe = await new SpawnCliProvider({ kind: "claude_code", runner }).probe();
  assert.equal(probe.ok, true, probe.message);
  assert.equal(probe.diagnostic?.code, "PROVIDER_AUTH_UNVERIFIED");
  assert.equal(probe.diagnostic?.severity, "warn");
  assert.match(probe.message, /auth unverified/i);
  assert.deepEqual(calls.map((c) => c.args), [["--version"], ["auth", "status"]]);
});

test("BC-3: executor and provider error details are sanitized in chatTurn diagnostics", async () => {
  const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScript", edits: [] } }] }]);
  const executor: ToolExecutor = async () => { throw new Error(BAD); };
  const execResult = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "full_auto" }), executor,
  });
  const toolDiag = execResult.diagnostics.find((d) => d.code === "TOOL_CALL_FAILED");
  assert.ok(toolDiag, JSON.stringify(execResult.diagnostics));
  assert.ok(!BAD_CHARS.test(toolDiag.message), JSON.stringify(toolDiag.message));
  assert.match(toolDiag.message, /badGNINWORHSx/);

  const throwingProvider: AgentProvider = {
    id: "spawn-claude-code",
    probe: async () => ({ ok: true, message: "ok" }),
    proposeTurn: async () => { throw new Error(BAD); },
  };
  const provResult = await runChatTurn({
    prompt: "p", selection: [], provider: throwingProvider,
    gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => "ok",
  });
  const provDiag = provResult.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
  assert.ok(provDiag, JSON.stringify(provResult.diagnostics));
  assert.ok(!BAD_CHARS.test(provDiag.message), JSON.stringify(provDiag.message));
});

// ---------- Fake DOM for renderer BC-3 leg (GUI-UNVERIFIED) ----------
class FakeClassList {
  private set = new Set<string>();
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
  private listeners = new Map<string, Array<(...args: never[]) => unknown>>();
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = new FakeClassList(this);
  }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v ?? ""); this.children = []; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  replaceChildren(...children: FakeEl[]): void { this.children = children; this.text = ""; }
  addEventListener(type: string, fn: (...args: never[]) => unknown): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  async dispatch(type: string): Promise<unknown> {
    let result: unknown;
    for (const fn of this.listeners.get(type) ?? []) result = await fn();
    return result;
  }
}
const RENDERER_IDS = [
  "diagnostics", "bridge-status", "session-picker", "refresh-button",
  "selection-status", "tools", "explorer-tree", "explorer-refresh",
  "explorer-status", "attached-selection", "chat-prompt", "chat-send",
  "chat-status", "chat-log", "approval-mode", "approval-prompt",
  "approval-summary", "approval-approve", "approval-deny",
];
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0));
}
async function makeRenderer(chatSend: (payload: unknown) => Promise<unknown>) {
  const els = new Map<string, FakeEl>();
  for (const id of RENDERER_IDS) els.set(id, new FakeEl("div"));
  els.get("approval-prompt")!.hidden = true;
  const api = {
    refresh: async () => ({ state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", tools: [], toolsError: null }),
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async (mode: string) => ({ ok: true, approvalMode: mode }),
    approvalDecision: async () => ({ ok: true }),
    explorerTree: async () => ({ tree: null, diagnostics: [] }),
    chatSend,
    onApprovalRequest: () => {},
  };
  const document = {
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => { const el = new FakeEl("#text"); el.textContent = text; return el; },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(join(__dirname, "../../renderer/app.js"), "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settle();
  return els;
}

test("BC-3 renderer (fake-DOM, GUI-UNVERIFIED): diagnostic and thrown error chars never reach chat status verbatim", async () => {
  const els = await makeRenderer(async () => ({
    providerText: "",
    steps: [],
    diagnostics: [{ code: "TOOL_CALL_FAILED", severity: "error", message: `failed: ${BAD}`, hint: `retry ${BAD}` }],
  }));
  els.get("chat-prompt")!.value = "hello";
  await els.get("chat-send")!.dispatch("click");
  await settle();
  const status1 = els.get("chat-status")!.textContent;
  assert.ok(!BAD_CHARS.test(status1), JSON.stringify(status1));
  assert.match(status1, /failed: badGNINWORHSx/);

  const els2 = await makeRenderer(async () => { throw new Error(BAD); });
  els2.get("chat-prompt")!.value = "hello";
  await els2.get("chat-send")!.dispatch("click");
  await settle();
  const status2 = els2.get("chat-status")!.textContent;
  assert.ok(!BAD_CHARS.test(status2), JSON.stringify(status2));
  assert.match(status2, /Chat failed: Error: badGNINWORHSx/);
});
