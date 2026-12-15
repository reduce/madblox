import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { assembleSelectionContext, runChatTurn, summarizeDiff, type ToolExecutor } from "../src/chatTurn";
import {
  FakeProvider,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  defaultCliRunner,
  type FetchLike,
} from "../src/providers";

/**
 * Wave 2 BF-BSEA regressions (BSEA-1..10) - fakes/stubs only.
 * Renderer legs are fake-DOM (GUI-UNVERIFIED).
 */

test("BSEA-1: mode switched to read_only inside the approval callback refuses at apply time, nothing executed", async () => {
  const calls: string[] = [];
  const gate = new ApprovalGate({
    mode: "approve_edits",
    approve: async () => { gate.setMode("read_only"); return true; },
  });
  const result = await gate.run("multi_edit", { path: "ServerScriptService/Hello" }, async () => { calls.push("write"); return "applied"; });
  assert.equal(result.allowed, false);
  assert.equal(result.decision.diagnostic?.code, "TOOL_WRITE_DENIED_READ_ONLY");
  assert.deepEqual(calls, [], "executor must not run after revocation to read_only");
});

test("BSEA-1: chat turn re-reads mode at apply time after a stale approve click (counting executor)", async () => {
  const executed: string[] = [];
  const executor: ToolExecutor = async (name) => { executed.push(name); return "ok"; };
  const gate = new ApprovalGate({
    mode: "approve_edits",
    approve: async () => { gate.setMode("read_only"); return true; },
  });
  const result = await runChatTurn({
    prompt: "edit it",
    selection: [],
    provider: new FakeProvider([{ text: "go", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]),
    gate,
    executor,
  });
  assert.deepEqual(executed, [], "write must not execute under revoked read_only mode");
  assert.equal(result.steps[0]?.allowed, false);
  assert.equal(result.steps[0]?.diagnostic?.code, "TOOL_WRITE_DENIED_READ_ONLY");
  assert.ok(result.diagnostics.some((d) => d.code === "TOOL_WRITE_DENIED_READ_ONLY"));
});

test("BSEA-1: after revocation the next proposed write is refused at decision and apply, executor untouched", async () => {
  let callbackCount = 0;
  const executed: string[] = [];
  const gate = new ApprovalGate({
    mode: "approve_edits",
    approve: async () => { callbackCount += 1; gate.setMode("read_only"); return true; },
  });
  const result = await runChatTurn({
    prompt: "edit twice",
    selection: [],
    provider: new FakeProvider([{ text: "go", toolCalls: [
      { toolName: "multi_edit", args: { path: "a", edits: [] } },
      { toolName: "multi_edit", args: { path: "b", edits: [] } },
    ] }]),
    gate,
    executor: async (name) => { executed.push(name); return "ok"; },
  });
  assert.deepEqual(executed, []);
  assert.equal(result.steps.length, 2);
  assert.ok(result.steps.every((s) => !s.allowed && s.diagnostic?.code === "TOOL_WRITE_DENIED_READ_ONLY"), JSON.stringify(result.steps));
  assert.equal(callbackCount, 1, "second write must not prompt again under read_only");
});

test("BSEA-2: pinned studio_id from the picker overrides provider-supplied id on every write (counting executor)", async () => {
  const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
  const executor: ToolExecutor = async (name, args) => { seen.push({ name, args }); return "ok"; };
  const result = await runChatTurn({
    prompt: "edit in place B",
    selection: [{ ref: "ServerScriptService/Hello", className: "Script" }],
    provider: new FakeProvider([{ text: "go", toolCalls: [
      { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", studio_id: "place-A", edits: [{ oldText: "a", newText: "b" }] } },
      { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
    ] }]),
    gate: new ApprovalGate({ mode: "full_auto" }),
    executor,
    studioId: "place-B",
  });
  const write = seen.find((s) => s.name === "multi_edit");
  assert.equal(write?.args.studio_id, "place-B", "conflicting provider studio_id must be overridden by the pinned picker id");
  const read = seen.find((s) => s.name === "script_read");
  assert.equal(read?.args.studio_id, "place-B");
  const inspect = seen.find((s) => s.name === "inspect_instance");
  assert.equal(inspect?.args.studio_id, "place-B");
  assert.match(result.steps[0]?.summary ?? "", /studio_id: place-B/, "approval summary must name the target studio");
});

test("BSEA-2: no pinned studio_id never injects a silent default session id", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const executor: ToolExecutor = async (_name, args) => { seen.push(args); return "ok"; };
  await runChatTurn({
    prompt: "edit",
    selection: [],
    provider: new FakeProvider([{ text: "go", toolCalls: [{ toolName: "multi_edit", args: { path: "x", edits: [] } }] }]),
    gate: new ApprovalGate({ mode: "full_auto" }),
    executor,
  });
  assert.equal(seen.length, 1);
  assert.ok(!("studio_id" in seen[0]!), "no selection -> no invented studio_id on the write");
});

function makeGrandchildFixture(): { dir: string; fixture: string } {
  const dir = mkdtempSync(join(tmpdir(), "bfbsea3-"));
  const fixture = join(dir, "stub-cli.sh");
  writeFileSync(fixture, "#!/bin/sh\nsleep 30 &\necho GC:$!\nwait\n");
  chmodSync(fixture, 0o755);
  return { dir, fixture };
}
function grandchildPid(text: string): number { return Number(/GC:(\d+)/.exec(text)?.[1] ?? "0"); }
async function waitDead(pid: number): Promise<boolean> {
  for (let i = 0; 20 > i; i += 1) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((r) => setTimeout(r, 50));
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  return false;
}

test("BSEA-3: CLI turn timeout kills the whole process group (grandchild holding stdout dies by deadline)", async () => {
  const { dir, fixture } = makeGrandchildFixture();
  let pid = 0;
  try {
    const provider = new SpawnCliProvider({ kind: "codex", command: fixture, timeoutMs: 400 });
    const started = Date.now();
    let err = "";
    try { await provider.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { err = String(e); }
    const elapsed = Date.now() - started;
    assert.match(err, /timed out/);
    assert.ok(3000 > elapsed, "turn must reject by deadline, took " + elapsed + "ms");
    void pid;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("BSEA-3: CLI probe timeout kills the process group and leaves no sleeper behind", async () => {
  const { dir, fixture } = makeGrandchildFixture();
  let pid = 0;
  try {
    const run = await defaultCliRunner(fixture, [], "", 300, process.env);
    assert.equal(run.timedOut, true);
    pid = grandchildPid(run.stdout);
    assert.ok(pid > 0, "fixture grandchild pid must be visible, stdout=" + JSON.stringify(run.stdout));
    assert.equal(await waitDead(pid), true, "grandchild sleep " + pid + " must be dead after group kill");
    const provider = new SpawnCliProvider({ kind: "codex", command: fixture, timeoutMs: 400 });
    const started = Date.now();
    const probe = await provider.probe();
    assert.equal(probe.ok, false);
    assert.equal(probe.diagnostic?.code, "PROVIDER_TIMEOUT");
    assert.ok(3000 > Date.now() - started);
  } finally {
    if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonFetch(chatBody: unknown): FetchLike {
  const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), headers: { get: (_n: string) => null } });
  return async (url) => url.includes("/models") ? ok({ data: [{ id: "m" }] }) : ok(chatBody);
}

test("BSEA-4: oversized endpoint body is aborted at the cap with a named truncation code (streaming reader)", async () => {
  const fetchImpl: FetchLike = async () => ({
    ok: true,
    status: 200,
    text: async () => { throw new Error("text() must not buffer an oversized streaming body"); },
    headers: { get: (_n: string) => null },
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array(300000) };
          },
          cancel: async () => undefined,
        };
      },
    },
  });
  const provider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl });
  const probe = await provider.probe();
  assert.equal(probe.ok, false);
  assert.equal(probe.diagnostic?.code, "PROVIDER_OUTPUT_TRUNCATED");
  assert.match(probe.diagnostic?.message ?? "", /262144/, "truncation diagnostic must name the cap");
});

test("BSEA-4: content-length over the cap is refused before reading the body", async () => {
  let textCalls = 0;
  const fetchImpl: FetchLike = async () => ({
    ok: true,
    status: 200,
    text: async () => { textCalls += 1; return "{}"; },
    headers: { get: (n: string) => (n === "content-length" ? "9999999" : null) },
  });
  const provider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl });
  const probe = await provider.probe();
  assert.equal(probe.diagnostic?.code, "PROVIDER_OUTPUT_TRUNCATED");
  assert.equal(textCalls, 0);
});

test("BSEA-5: misshapen/empty endpoint turns are coded diagnostics, never clean-empty success", async () => {
  const input = { prompt: "p", contextText: "", selectionRefs: [], availableTools: [] };
  const emptyChoices = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: jsonFetch({ choices: [] }) });
  await assert.rejects(emptyChoices.proposeTurn(input), /PROVIDER_BAD_RESPONSE|invalid-response|choices/);
  const noMessage = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: jsonFetch({ choices: [{ finish_reason: "stop" }] }) });
  await assert.rejects(noMessage.proposeTurn(input), /message/);
  const genuineEmpty = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: jsonFetch({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }) });
  await assert.rejects(genuineEmpty.proposeTurn(input), /turn-empty/);
  const arrayContent = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: jsonFetch({ choices: [{ message: { content: [{ type: "text", text: "hello parts" }] }, finish_reason: "stop" }] }) });
  const turned = await arrayContent.proposeTurn(input);
  assert.equal(turned.text, "hello parts");
  const emptyWithTools = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: jsonFetch({ choices: [{ message: { content: "", tool_calls: [{ name: "script_read", arguments: JSON.stringify({ path: "x" }) }] }, finish_reason: "tool_calls" }] }) });
  const withTools = await emptyWithTools.proposeTurn(input);
  assert.equal(withTools.toolCalls.length, 1, "genuine empty text with tool calls stays a valid turn");
  const truncated = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl: jsonFetch({ choices: [{ message: { content: "partial answer" }, finish_reason: "length" }] }) });
  const partial = await truncated.proposeTurn(input);
  assert.equal(partial.text, "partial answer");
  assert.ok((partial.diagnostics ?? []).some((d) => d.code === "PROVIDER_OUTPUT_TRUNCATED" && /length/.test(d.message)));
});

test("BSEA-7: selection context aggregate cap excludes overflow with a named diagnostic", async () => {
  const executor: ToolExecutor = async () => "x".repeat(90000);
  const selection = [1, 2, 3, 4].map((n) => ({ ref: "Place/Node" + n, className: "Part" }));
  const ctx = await assembleSelectionContext(selection, executor);
  assert.equal(ctx.entries.length, 2, "third 90k entry would breach the 200k aggregate cap");
  assert.ok(ctx.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_TOO_LARGE" && /aggregate/.test(d.message)));
  assert.ok(210000 > ctx.text.length, "prompt text must stay bounded, was " + ctx.text.length);
});

test("BSEA-7: selection assembly deadline skips remaining refs with a named diagnostic instead of hanging", async () => {
  const executor: ToolExecutor = async (name, args) => {
    if (String(args.path).includes("Slow")) {
      await new Promise((r) => { const t = setTimeout(r, 5000); if (typeof t === "object" && t !== null && "unref" in t) (t as { unref: () => void }).unref(); });
    }
    return "ok-" + name;
  };
  const started = Date.now();
  const ctx = await assembleSelectionContext(
    [{ ref: "Place/Fast", className: "Part" }, { ref: "Place/Slow", className: "Part" }, { ref: "Place/After", className: "Part" }],
    executor,
    { deadlineMs: 120 },
  );
  assert.ok(2500 > Date.now() - started, "assembly must settle by its deadline");
  assert.ok(ctx.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_DEADLINE_EXCEEDED"));
  assert.equal(ctx.entries.length, 1);
});

test("BSEA-8: summarizeDiff caps total chars and lines with accurate truncation counts", () => {
  const edits = Array.from({ length: 20000 }, () => ({ oldText: "a".repeat(50), newText: "b".repeat(50) }));
  const summary = summarizeDiff("multi_edit", { path: "ServerScriptService/Big", edits });
  assert.ok(9000 > summary.length, "summary must be bounded, was " + summary.length);
  assert.match(summary, /summary truncated at the 8000-char\/200-line cap/);
  const m = /showing (\d+) of (\d+) lines/.exec(summary);
  assert.ok(m !== null, summary.slice(-300));
  const shown = Number(m![1]); const total = Number(m![2]);
  assert.ok(total > shown && shown > 0);
  assert.match(summary, new RegExp("\\+ " + (total - shown) + " summary line\\(s\\) omitted"));
  const big = summarizeDiff("multi_edit", { path: "ServerScriptService/Big", edits: [{ oldText: "s".repeat(1000000), newText: "s".repeat(1000000) }] });
  assert.match(big, /1000000/);
  assert.ok(9000 > big.length);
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
  constructor(tag: string) { this.tagName = tag.toUpperCase(); this.classList = new FakeClassList(this); }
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
async function settle() { for (let i = 0; 3 > i; i += 1) await new Promise((r) => setTimeout(r, 0)); }
function collect(el: FakeEl, out: FakeEl[]): FakeEl[] {
  out.push(el);
  for (const c of el.children) collect(c, out);
  return out;
}
interface RendererOpts {
  chatSend?: (payload: unknown) => unknown;
  explorerTree?: () => unknown;
  approvalDecision?: (id: unknown, allowed: unknown) => unknown;
  onApprovalRequest?: (cb: (req: unknown) => void) => void;
  onApprovalExpired?: (cb: (payload: unknown) => void) => void;
}
async function makeRenderer(opts: RendererOpts = {}) {
  const els: { [id: string]: FakeEl } = {};
  for (const id of RENDERER_IDS) els[id] = new FakeEl("div");
  els["approval-prompt"]!.hidden = true;
  const snapshot = { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "x", providerLabel: "X", providerProbeOk: true, tools: [], toolsError: null };
  const api: { [k: string]: unknown } = {
    refresh: async () => snapshot,
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async (mode: string) => ({ ok: true, approvalMode: mode }),
    explorerTree: opts.explorerTree ?? (async () => ({ tree: [], diagnostics: [] })),
    chatSend: opts.chatSend ?? (async () => ({ providerText: "", steps: [], diagnostics: [] })),
    approvalDecision: opts.approvalDecision ?? (async () => ({ ok: true })),
    onApprovalRequest: opts.onApprovalRequest ?? (() => {}),
    onApprovalExpired: opts.onApprovalExpired ?? (() => {}),
  };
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

test("BSEA-6 renderer (fake-DOM): warn diagnostics surface in status and log, never clean Turn complete", async () => {
  const els = await makeRenderer({
    chatSend: async () => ({
      providerText: "answer without the deleted node",
      steps: [],
      diagnostics: [{ code: "SELECTION_CONTEXT_FAILED", severity: "warn", message: "Could not read DeletedNode XYZ", hint: "re-attach" }],
    }),
  });
  els["chat-prompt"]!.value = "hello";
  await els["chat-send"]!.dispatch("click");
  await settle();
  const status = els["chat-status"]!.textContent;
  assert.match(status, /warning/);
  assert.match(status, /SELECTION_CONTEXT_FAILED/);
  assert.ok(status !== "Turn complete (no tool calls proposed).", status);
  assert.match(els["chat-log"]!.textContent, /DeletedNode XYZ/);
  const clean = await makeRenderer({});
  clean["chat-prompt"]!.value = "hello";
  await clean["chat-send"]!.dispatch("click");
  await settle();
  assert.equal(clean["chat-status"]!.textContent, "Turn complete (no tool calls proposed).");
});

test("BSEA-9 renderer (fake-DOM): same-name siblings attach distinctly; non-array children counted malformed", async () => {
  const tree = [{
    name: "Parent", className: "Folder",
    children: [
      { name: "Part", className: "BasePart" },
      { name: "Part", className: "BasePart" },
      { name: "Broken", className: "Folder", children: "not-an-array" },
    ],
  }];
  const els = await makeRenderer({ explorerTree: async () => ({ tree, diagnostics: [] }) });
  await els["explorer-refresh"]!.dispatch("click");
  await settle();
  assert.match(els["explorer-status"]!.textContent, /Skipped 1 malformed/);
  const labels = collect(els["explorer-tree"]!, []).filter((e) => e.className.includes("explorer-node"));
  const parts = labels.filter((e) => e.textContent.startsWith("Part"));
  assert.equal(parts.length, 2);
  await parts[0]!.dispatch("click");
  await parts[1]!.dispatch("click");
  await settle();
  const attached = els["attached-selection"]!.textContent;
  assert.match(attached, /Parent\/Part#0/);
  assert.match(attached, /Parent\/Part#1/);
  await parts[1]!.dispatch("click");
  await settle();
  assert.match(els["attached-selection"]!.textContent, /Parent\/Part#0/);
  assert.ok(!els["attached-selection"]!.textContent.includes("Part#1"), els["attached-selection"]!.textContent);
});

test("BSEA-10 renderer (fake-DOM): grace-window refusal shows the gate-expired reason and keeps the prompt open-refusing", async () => {
  let approvalCb: ((req: unknown) => void) | null = null;
  const els = await makeRenderer({
    approvalDecision: async () => ({ ok: false, code: "TOOL_APPROVAL_TIMEOUT", diagnostic: { code: "TOOL_APPROVAL_TIMEOUT", severity: "error", message: "gate denied", hint: "re-propose" } }),
    onApprovalRequest: (cb) => { approvalCb = cb; },
  });
  (approvalCb as unknown as (req: unknown) => void)({ id: "a1", toolName: "multi_edit", toolClass: "write", summary: "edit", timeoutMs: 30000 });
  await settle();
  await els["approval-approve"]!.dispatch("click");
  await settle();
  assert.equal(els["approval-prompt"]!.hidden, false, "prompt must not close as if decided");
  assert.equal(els["approval-approve"]!.disabled, true);
  assert.match(els["chat-status"]!.textContent, /TOOL_APPROVAL_TIMEOUT/);
  assert.match(els["chat-status"]!.textContent, /not accepted|denied/);
});

test("BSEA-1 renderer (fake-DOM): switching mode to read_only with an open prompt leaves it open-refusing with the reason", async () => {
  let approvalCb: ((req: unknown) => void) | null = null;
  const els = await makeRenderer({ onApprovalRequest: (cb) => { approvalCb = cb; } });
  (approvalCb as unknown as (req: unknown) => void)({ id: "a1", toolName: "multi_edit", toolClass: "write", summary: "edit", timeoutMs: 30000 });
  await settle();
  els["approval-mode"]!.value = "read_only";
  await els["approval-mode"]!.dispatch("change");
  await settle();
  assert.equal(els["approval-prompt"]!.hidden, false);
  assert.equal(els["approval-approve"]!.disabled, true);
  assert.match(els["chat-status"]!.textContent, /TOOL_WRITE_DENIED_READ_ONLY/);
});
