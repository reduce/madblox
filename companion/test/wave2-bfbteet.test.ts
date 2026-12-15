import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import * as vm from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { parseBrokerTimeoutMs } from "../src/broker";
import { assembleSelectionContext, runChatTurn, summarizeDiff } from "../src/chatTurn";
import { OpenAiCompatibleProvider, SpawnCliProvider, providerLabelFor, type AgentProvider, type FetchLike, type ProviderTurnInput } from "../src/providers";

/**
 * Wave 2 BF-BTEET: regression legs for BTEET findings F-1..F-18
 * (.wave/findings/BTEET.md + review classification in .wave/bteet-x.md).
 * F-6/F-9 are expectation revisions in wave2-bteetx.test.ts (no prod change).
 */
const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const turnInput: ProviderTurnInput = { prompt: "hi", contextText: "", selectionRefs: [], availableTools: [] };
const tmpDirs: string[] = [];
const servers: Server[] = [];
const pids: number[] = [];
function trackTmp(): string { const d = mkdtempSync(join(tmpdir(), "w2bfbteet-")); tmpDirs.push(d); return d; }
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
afterEach(async () => {
  for (const pid of pids.splice(0)) {
    if (!pidAlive(pid)) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  for (const s of servers.splice(0)) {
    const srv = s as Server & { closeAllConnections?: () => void };
    try { srv.closeAllConnections?.(); } catch { /* */ }
    await new Promise((r) => { try { srv.close(() => r(undefined)); } catch { r(undefined); } });
  }
  for (const d of tmpDirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* */ } }
});
function readPidFile(path: string): number | null {
  try { const n = Number(readFileSync(path, "utf8").trim()); if (Number.isInteger(n) && n > 0) { pids.push(n); return n; } } catch { /* */ }
  return null;
}
async function until(fn: () => boolean, ms = 8000) {
  const t0 = Date.now();
  while (ms > Date.now() - t0) { if (fn()) return true; await sleep(10); }
  return fn();
}

const FAKE_CLI = [
  "#!/usr/bin/env node",
  "const fs=require('fs');const {spawn}=require('child_process');",
  "const mode=process.env.FAKECLI_MODE||'success';",
  "if(process.env.FAKECLI_PIDFILE){try{fs.writeFileSync(process.env.FAKECLI_PIDFILE,String(process.pid));}catch{}}",
  "const argv=process.argv.slice(2);",
  "if(argv.includes('--version')){process.stdout.write('fake 1.0\\n');process.exit(0);}",
  "if(argv.includes('auth')||argv.includes('login')||argv.includes('status')){process.stdout.write('signed in\\n');process.exit(0);}",
  "let stdin='';process.stdin.on('data',c=>{stdin+=c;});process.stdin.on('end',()=>{",
  " if(mode==='signedout'){process.stderr.write('401 not logged in, run login first\\n');process.exit(1);}",
  " if(mode==='gcsetsid'){ const gc=\"setInterval(()=>{require('fs').appendFileSync(process.env.FAKECLI_MARKER,'x')},200)\"; const c=spawn(process.execPath,['-e',gc],{detached:true,stdio:'ignore',env:process.env}); c.unref(); if(process.env.FAKECLI_GCPID){try{fs.writeFileSync(process.env.FAKECLI_GCPID,String(c.pid));}catch{}} setInterval(()=>{},1000); return; }",
  " process.stdout.write(JSON.stringify({text:'ok-reply',toolCalls:[]})+'\\n');",
  "});",
].join("\n");
function makeFakeCli(dir: string, name: string): string {
  const p = join(dir, name);
  writeFileSync(p, FAKE_CLI);
  chmodSync(p, 0o755);
  return p;
}
function cliProvider(command: string, dir: string, mode: string, timeoutMs?: number): SpawnCliProvider {
  return new SpawnCliProvider({
    kind: "claude_code",
    command,
    env: { ...process.env, FAKECLI_MODE: mode, FAKECLI_PIDFILE: join(dir, "pid.txt"), FAKECLI_MARKER: join(dir, "marker.txt"), FAKECLI_GCPID: join(dir, "gcpid.txt") },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

test("BF-BTEET F-1: setsid grandchild proven dead on timeout", { timeout: 60000 }, async () => {
  const dir = trackTmp();
  const cmd = makeFakeCli(dir, "fake.js");
  const provider = cliProvider(cmd, dir, "gcsetsid", 700);
  const t0 = Date.now();
  let errText = "";
  try { await provider.proposeTurn(turnInput); } catch (e) { errText = e instanceof Error ? e.message : String(e); }
  const elapsed = Date.now() - t0;
  assert.ok(/timed out/i.test(errText), `timeout named: ${errText}`);
  assert.ok(2500 > elapsed, `settled by deadline+kill-proof window: ${elapsed}ms`);
  const gcPid = readPidFile(join(dir, "gcpid.txt"));
  const leaderPid = readPidFile(join(dir, "pid.txt"));
  assert.ok(gcPid !== null && leaderPid !== null, "leader+grandchild pids recorded");
  await sleep(300);
  const size1 = existsSync(join(dir, "marker.txt")) ? readFileSync(join(dir, "marker.txt")).length : 0;
  await sleep(500);
  const size2 = existsSync(join(dir, "marker.txt")) ? readFileSync(join(dir, "marker.txt")).length : 0;
  assert.equal(size2, size1, `grandchild marker must stop growing (${size1}->${size2})`);
  assert.equal(pidAlive(gcPid), false, `grandchild ${gcPid} dead`);
  assert.equal(pidAlive(leaderPid), false, `leader ${leaderPid} dead`);
});

test("BF-BTEET F-5: finish_reason=length tool calls refused, zero executions", { timeout: 60000 }, async () => {
  const fetchImpl: FetchLike = async (url) => {
    const u = String(url);
    const payload = u.includes("/models")
      ? { data: [{ id: "real-model" }] }
      : { choices: [{ message: { content: "partial", tool_calls: [{ function: { name: "multi_edit", arguments: JSON.stringify({ path: "A/B", edits: [{ oldText: "a", newText: "X" }] }) } }] }, finish_reason: "length" }] };
    return { status: 200, ok: true, headers: new Headers(), text: async () => JSON.stringify(payload) } as unknown as Response;
  };
  const provider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "real-model", fetchImpl });
  let execs = 0;
  const gate = new ApprovalGate({ mode: "full_auto" });
  const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: async () => { execs += 1; return { applied: true }; } });
  assert.equal(execs, 0, "counting executor must stay 0 under full_auto");
  assert.ok(turn.steps.every((s) => !s.applied), "no step applied");
  assert.ok(turn.diagnostics.some((d) => d.code === "PROVIDER_OUTPUT_TRUNCATED"), `truncated coded diag: ${turn.diagnostics.map((d) => d.code).join(",")}`);
});

test("BF-BTEET F-17 + F-10 sanitizer: selection adjudicated on sanitized text", { timeout: 60000 }, async () => {
  const raw = "x".repeat(99900) + "\u0001".repeat(600);
  const ctx = await assembleSelectionContext([{ ref: "A/RefD", className: "Folder" }], async () => raw);
  assert.equal(ctx.entries.length, 1, "under-cap-after-sanitize ref included");
  const ctx2 = await assembleSelectionContext([{ ref: "A/Bidi", className: "Folder" }], async () => "ok\u061c\u2066\u2060tail");
  assert.ok(!ctx2.text.includes("\u061c") && !ctx2.text.includes("\u2066") && !ctx2.text.includes("\u2060"), "bidi/format controls stripped from outbound context text");
  assert.ok(ctx2.text.includes("oktail"), "sanitized content sent");
});

test("BF-BTEET F-2: signed-out turn keeps sign-in remedy; labels per provider", { timeout: 60000 }, async () => {
  const dir = trackTmp();
  const cmd = makeFakeCli(dir, "fake.js");
  const provider = cliProvider(cmd, dir, "signedout");
  const probe = await provider.probe();
  assert.ok(probe.ok, `pre-swap probe ok: ${probe.message}`);
  let execs = 0;
  const turn = await runChatTurn({ prompt: "hi", provider, gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { execs += 1; return {}; } });
  const text = JSON.stringify(turn.diagnostics);
  assert.equal(execs, 0);
  assert.ok(turn.diagnostics.some((d) => d.code === "PROVIDER_SIGNED_OUT"), `structured signed-out code: ${text.slice(0, 300)}`);
  assert.ok(/sign in|login/i.test(text), "sign-in remedy preserved");
  assert.ok(!/install/i.test(text), `no install advice for signed-out CLI: ${text.slice(0, 300)}`);
  const codex = new SpawnCliProvider({ kind: "codex", command: cmd });
  assert.equal(codex.id, "spawn-codex");
  assert.equal(providerLabelFor(codex.id), "Codex", "codex fixture not labelled Claude");
  assert.equal(providerLabelFor(provider.id), "Claude Code");
});

test("BF-BTEET F-3: signal-ignoring text() rejected at deadline", { timeout: 60000 }, async () => {
  const fetchImpl: FetchLike = async () => ({
    status: 200, ok: true, headers: new Headers(),
    text: async () => { await sleep(1500); return JSON.stringify({ choices: [{ message: { content: "late" }, finish_reason: "stop" }] }); },
  } as unknown as Response);
  const provider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", timeoutMs: 300, fetchImpl });
  const t0 = Date.now();
  let errText = "";
  try { await provider.proposeTurn(turnInput); } catch (e) { errText = e instanceof Error ? e.message : String(e); }
  const elapsed = Date.now() - t0;
  assert.ok(900 > elapsed, `settled at deadline, not late success: ${elapsed}ms`);
  assert.ok(/timed out|300ms/.test(errText), `timeout named: ${errText}`);
});

async function startCountingStub(handler: (url: string, res: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method ?? ""} ${req.url ?? ""}`);
    req.on("data", () => undefined);
    req.on("end", () => handler(req.url ?? "", res));
  });
  servers.push(server);
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", () => resolve(undefined)); });
  const port = (server.address() as unknown as { port: number }).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}
function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

test("BF-BTEET F-4: 500 preflight single request; empty models probe refused; preflight cached", { timeout: 60000 }, async () => {
  {
    const stub = await startCountingStub((_url, res) => sendJson(res, 200, { data: [] }));
    const p = new OpenAiCompatibleProvider({ baseUrl: stub.baseUrl, model: "real-model", timeoutMs: 2000 });
    const probe = await p.probe();
    assert.equal(probe.ok, false, "empty models list probe NOT ok");
    assert.equal(probe.diagnostic?.code, "PROVIDER_MODEL_NOT_OFFERED");
    assert.ok(/real-model/.test(probe.diagnostic?.message ?? ""), "names configured model");
  }
  {
    const stub = await startCountingStub((url, res) => {
      if (url.startsWith("/v1/models")) { sendJson(res, 500, { error: "boom" }); return; }
      sendJson(res, 200, { choices: [{ message: { content: "should-not-send" }, finish_reason: "stop" }] });
    });
    const p = new OpenAiCompatibleProvider({ baseUrl: stub.baseUrl, model: "real-model", timeoutMs: 2000 });
    let errText = "";
    try { await p.proposeTurn(turnInput); } catch (e) { errText = e instanceof Error ? e.message : String(e); }
    assert.ok(/500/.test(errText), `500 surfaced: ${errText}`);
    assert.equal(stub.requests.length, 1, `exactly 1 request (no fallthrough re-request): ${stub.requests.join(",")}`);
  }
  {
    const stub = await startCountingStub((url, res) => {
      if (url.startsWith("/v1/models")) { sendJson(res, 200, { data: [{ id: "real-model" }] }); return; }
      sendJson(res, 200, { choices: [{ message: { content: "hi-ok" }, finish_reason: "stop" }] });
    });
    const p = new OpenAiCompatibleProvider({ baseUrl: stub.baseUrl, model: "real-model", timeoutMs: 2000 });
    const probe = await p.probe();
    assert.ok(probe.ok, "probe ok seeds model check");
    const before = stub.requests.length;
    await p.proposeTurn(turnInput);
    await p.proposeTurn(turnInput);
    const sent = stub.requests.slice(before);
    assert.equal(sent.length, 2, `preflight not duplicated per send: ${sent.join(",")}`);
    assert.ok(sent.every((r) => r.includes("/chat/completions")), "sends are chat-only after probe");
  }
});

test("BF-BTEET F-14: fractional timeouts diagnosed at every validator", { timeout: 60000 }, async () => {
  assert.ok(new SpawnCliProvider({ kind: "claude_code", command: "/nonexistent", timeoutMs: 1.9 }).timeoutDiagnostic !== null, "SpawnCli fractional diagnosed");
  assert.ok(new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", timeoutMs: 0.5 }).timeoutDiagnostic !== null, "OpenAi fractional diagnosed");
  const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 1.9, approve: async () => true });
  assert.ok((gate as unknown as { timeoutDiagnostic?: unknown }).timeoutDiagnostic != null, "ApprovalGate fractional diagnosed");
  for (const raw of ["1e3", "0x10", " 100 ", "1.9"]) {
    const parsed = parseBrokerTimeoutMs(raw);
    assert.ok(parsed.diagnostic !== null, `broker env ${JSON.stringify(raw)} diagnosed`);
  }
  assert.equal(parseBrokerTimeoutMs("100").timeoutMs, 100);
  const ctx = await assembleSelectionContext([{ ref: "A/B", className: "Folder" }], async () => "ok", { maxTotalChars: 0 });
  assert.ok(ctx.diagnostics.some((d) => /maxTotalChars|invalid/i.test(d.code + d.message)), "selection maxTotalChars invalid diagnosed");
  const ctxFrac = await assembleSelectionContext([{ ref: "A/B", className: "Folder" }], async () => "ok", { maxTotalChars: 1.5 });
  assert.ok(ctxFrac.diagnostics.some((d) => /maxTotalChars|invalid/i.test(d.code + d.message)), "selection maxTotalChars fractional diagnosed");
});

test("BF-BTEET F-16: quoted/CRLF commands spawn; CRLF key refused redacted", { timeout: 60000 }, async () => {
  const dir = trackTmp();
  const spacedDir = join(dir, "dir with spaces");
  mkdirSync(spacedDir, { recursive: true });
  const spacedCmd = makeFakeCli(spacedDir, "fake cli.js");
  const quoted = new SpawnCliProvider({ kind: "claude_code", command: `"${spacedCmd}"`, env: { ...process.env, FAKECLI_MODE: "success" } });
  const r1 = await quoted.proposeTurn(turnInput);
  assert.equal(r1.text, "ok-reply", "quoted spaced path spawns");
  const plainCmd = makeFakeCli(dir, "plain.js");
  const crlf = new SpawnCliProvider({ kind: "claude_code", command: `${plainCmd}\r\n`, env: { ...process.env, FAKECLI_MODE: "success" } });
  const r2 = await crlf.proposeTurn(turnInput);
  assert.equal(r2.text, "ok-reply", "CRLF command trimmed and spawns");
  let fetchCalls = 0;
  const fetchImpl: FetchLike = async () => { fetchCalls += 1; return { status: 200, ok: true, headers: new Headers(), text: async () => "{}" } as unknown as Response; };
  const evil = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "key\r\nX-Injected: 1", fetchImpl });
  let errText = "";
  try { await evil.proposeTurn(turnInput); } catch (e) { errText = e instanceof Error ? e.message : String(e); }
  assert.equal(fetchCalls, 0, "CRLF key refused pre-dispatch");
  assert.ok(/key|header|invalid/i.test(errText) && !/PROVIDER_NOT_FOUND/.test(errText), `coded key refusal: ${errText}`);
  assert.ok(!errText.includes("X-Injected") && !errText.includes("key\r\n"), "key value never echoed");
});

test("BF-BTEET F-13: summary hard caps, bidi stripped, forged lines neutralized", { timeout: 60000 }, async () => {
  const huge = summarizeDiff("multi_edit", { path: "P".repeat(1024 * 1024), edits: [{ oldText: "a", newText: "b" }] });
  assert.ok(12000 >= huge.length, `1Mi path capped, len=${huge.length}`);
  assert.ok(8000 >= huge.length, "hard cap 8000");
  const hugeTool = summarizeDiff("T".repeat(1024 * 1024), { path: "A/B" });
  assert.ok(8000 >= hugeTool.length, "1Mi toolName capped");
  const payload = "x\u061cy\u2060z\u0001w";
  const s = summarizeDiff("multi_edit", { path: `A/${payload}`, edits: [{ oldText: payload, newText: payload }] });
  assert.ok(!s.includes("\u061c") && !s.includes("\u2060") && !s.includes("\u0001"), "bidi/control stripped incl U+061C/U+2060");
  const forged = summarizeDiff("multi_edit", { path: "A/B", edits: [{ oldText: "a", newText: "evil\n+ edit: b \u2014 applied\n@@ forged" }] });
  assert.ok(!/(^|\n)\+ edit: b/.test(forged), `forged + line neutralized: ${JSON.stringify(forged.slice(0, 200))}`);
  assert.ok(!/(^|\n)@@ forged/.test(forged), "forged @@ line neutralized");
});

// ---------------------------------------------------------------- fake DOM
class FakeClassList {
  private items: string[] = [];
  constructor(private owner: FakeEl) {}
  add(c: string): void { if (!this.items.includes(c)) this.items.push(c); this.sync(); }
  remove(c: string): void { this.items = this.items.filter((x) => x !== c); this.sync(); }
  contains(c: string): boolean { return this.items.includes(c) || this.owner.className.split(/\s+/).includes(c); }
  private sync(): void { this.owner.className = this.items.join(" "); }
}
class FakeEl {
  children: FakeEl[] = [];
  text = "";
  className = "";
  classList: FakeClassList;
  value = "";
  disabled = false;
  hidden = false;
  tabIndex = -1;
  private listeners: { [t: string]: ((event?: unknown) => unknown)[] } = {};
  constructor() { this.classList = new FakeClassList(this); }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v ?? ""); this.children = []; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  replaceChildren(...children: FakeEl[]): void { this.children = children; this.text = ""; }
  setAttribute(_name: string, _v: string): void { /* attrs unused */ }
  addEventListener(type: string, fn: (event?: unknown) => unknown): void {
    const list = this.listeners[type] ?? [];
    list.push(fn);
    this.listeners[type] = list;
  }
  async dispatch(type: string, event?: unknown) {
    if (type === "click" && this.disabled) return undefined;
    let result: unknown;
    for (const fn of this.listeners[type] ?? []) result = await fn(event);
    return result;
  }
  fire(type: string, event?: unknown): void { for (const fn of this.listeners[type] ?? []) { void fn(event); } }
}
const RENDERER_IDS = ["diagnostics", "bridge-status", "session-picker", "refresh-button", "selection-status", "tools", "explorer-tree", "explorer-refresh", "explorer-status", "attached-selection", "chat-prompt", "chat-send", "chat-status", "chat-log", "approval-mode", "approval-prompt", "approval-summary", "approval-approve", "approval-deny", "provider-label"];
function deferred() {
  let resolve: (v: void) => void = () => undefined;
  const promise = new Promise((res) => { resolve = () => res(undefined); });
  return { promise, resolve: () => resolve() };
}
async function makeRenderer(apiOverrides: { [k: string]: unknown }) {
  const els: { [id: string]: FakeEl } = {};
  for (const id of RENDERER_IDS) els[id] = new FakeEl();
  els["approval-prompt"]!.hidden = true;
  let approvalCb: ((req: unknown) => void) | null = null;
  let expiredCb: ((payload: unknown) => void) | null = null;
  const snapshot = { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "spawn-claude-code", providerLabel: "Claude Code", providerProbeOk: true, tools: [], toolsError: null };
  const api: { [k: string]: unknown } = {
    refresh: async () => snapshot,
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async (mode: string) => ({ ok: true, approvalMode: mode }),
    explorerTree: async () => ({ tree: [], diagnostics: [] }),
    chatSend: async () => ({ providerText: "", steps: [], diagnostics: [] }),
    approvalDecision: async () => ({ ok: true }),
    onApprovalRequest: (cb: (req: unknown) => void) => { approvalCb = cb; },
    onApprovalExpired: (cb: (payload: unknown) => void) => { expiredCb = cb; },
    ...apiOverrides,
  };
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    createElement: (_tag: string) => new FakeEl(),
    createTextNode: (text: string) => { const e = new FakeEl(); e.textContent = text; return e; },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(APP_JS, "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Map, Set, Array, Object, String, Number, Math, Date, RegExp, Error });
  await sleep(20);
  return {
    els, api,
    fireApproval: (req: unknown) => { if (approvalCb) approvalCb(req); },
    fireExpired: (payload: unknown) => { if (expiredCb) expiredCb(payload); },
  };
}
function collectEls(el: FakeEl, out: FakeEl[] = []): FakeEl[] { out.push(el); for (const c of el.children) collectEls(c, out); return out; }
function nodeSpans(r: { els: { [id: string]: FakeEl } }): FakeEl[] {
  return collectEls(r.els["explorer-tree"]!).filter((e) => e.className.includes("explorer-node"));
}

test("BF-BTEET F-8: quoted stale ref marked stale like unquoted", { timeout: 60000 }, async () => {
  const tree = [{ name: "ServerScriptService", className: "Folder", children: [{ name: "World", className: "Script", path: "ServerScriptService/World" }, { name: 'He"llo', className: "Script", path: 'ServerScriptService/He"llo' }] }];
  const r = await makeRenderer({
    explorerTree: async () => ({ tree, diagnostics: [] }),
    chatSend: async () => ({
      providerText: "ok", steps: [],
      diagnostics: [{ code: "SELECTION_CONTEXT_FAILED", severity: "warn", message: 'Explorer selection "ServerScriptService/He"llo" context via inspect_instance: instance not found: ServerScriptService/He"llo', hint: "check studio" }],
    }),
  });
  await r.els["explorer-refresh"]!.dispatch("click");
  await sleep(20);
  const quotedSpan = nodeSpans(r).find((s) => s.textContent.includes('He"llo'));
  assert.ok(quotedSpan, "quoted span rendered");
  await quotedSpan!.dispatch("click");
  await sleep(10);
  r.els["chat-prompt"]!.value = "hi";
  await r.els["chat-send"]!.dispatch("click");
  await until(() => r.els["chat-send"]!.disabled === false && r.els["chat-status"]!.textContent !== "Sending\u2026");
  const attached = r.els["attached-selection"]!.textContent;
  assert.ok(/stale/i.test(attached) && attached.includes('He"llo'), `quoted ref marked stale: ${attached}`);
});

test("BF-BTEET F-10: send re-entry refused on all paths; invisible prompts refused", { timeout: 60000 }, async () => {
  const gate = deferred();
  let underlyingCalls = 0;
  const r = await makeRenderer({
    chatSend: async () => { underlyingCalls += 1; await gate.promise; return { providerText: "ok", steps: [], diagnostics: [] }; },
  });
  r.els["chat-prompt"]!.value = "first";
  void r.els["chat-send"]!.dispatch("click");
  await sleep(30);
  r.els["chat-prompt"]!.fire("keydown", { key: "Enter" });
  void (r.api["chatSend"] as (p: unknown) => unknown)({ prompt: "direct", selection: [] });
  void (r.api["chatSend"] as (p: unknown) => unknown)({ prompt: "direct2", selection: [] });
  await sleep(50);
  assert.equal(underlyingCalls, 1, `exactly-1 executes under storm (button+Enter+direct IPC): ${underlyingCalls}`);
  gate.resolve();
  await until(() => r.els["chat-send"]!.disabled === false && r.els["chat-status"]!.textContent !== "Sending\u2026");
  for (const val of ["\u2066", "\u061c", "\u200b"]) {
    const before: number = underlyingCalls;
    r.els["chat-prompt"]!.value = val;
    await r.els["chat-send"]!.dispatch("click");
    await sleep(30);
    assert.equal(underlyingCalls, before, "invisible prompt never reaches provider");
    assert.ok(/Write a prompt first/.test(r.els["chat-status"]!.textContent), `status refuses invisible: ${r.els["chat-status"]!.textContent}`);
  }
});

test("BF-BTEET F-11/F-18: refresh coalesced, newest wins", { timeout: 60000 }, async () => {
  let refreshCalls = 0;
  const r = await makeRenderer({
    refresh: async () => {
      const idx = refreshCalls;
      refreshCalls += 1;
      await sleep(idx === 0 ? 120 : 10);
      const label = idx === 0 ? "OldAgent" : "NewAgent";
      return { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "fake", providerLabel: label, providerProbeOk: true, tools: [], toolsError: null };
    },
  });
  for (let i = 0; 20 > i; i += 1) { r.els["refresh-button"]!.disabled = false; void r.els["refresh-button"]!.dispatch("click"); }
  await sleep(400);
  assert.ok(2 >= refreshCalls, `refresh coalesced to at most 2 calls per burst, got ${refreshCalls}`);
  assert.ok(r.els["provider-label"]!.textContent.includes("NewAgent"), `final label = newest request: ${r.els["provider-label"]!.textContent}`);
  assert.equal(r.els["refresh-button"]!.disabled, false, "refresh button re-enabled");
});

test("BF-BTEET F-12: DAG shared subtree renders twice; true cycle cut", { timeout: 60000 }, async () => {
  const shared: { [k: string]: unknown } = { name: "Shared", className: "Folder", children: [{ name: "Leaf", className: "Script" }] };
  const dag = [{ name: "P1", className: "Folder", children: [shared] }, { name: "P2", className: "Folder", children: [shared] }];
  const r = await makeRenderer({ explorerTree: async () => ({ tree: dag, diagnostics: [] }) });
  await r.els["explorer-refresh"]!.dispatch("click");
  await sleep(30);
  const text = r.els["explorer-tree"]!.textContent;
  const status = r.els["explorer-status"]!.textContent;
  assert.ok(text.split("Shared").length - 1 >= 2, `shared subtree under both parents: ${text.slice(0, 160)}`);
  assert.ok(!/cycl|skipped: [1-9]/i.test(status), `shared subtree not counted cyclic: ${status}`);
  const a: { [k: string]: unknown } = { name: "A", className: "Folder" };
  const b: { [k: string]: unknown } = { name: "B", className: "Folder", children: [a] };
  a["children"] = [b];
  const r2 = await makeRenderer({ explorerTree: async () => ({ tree: [a], diagnostics: [] }) });
  await r2.els["explorer-refresh"]!.dispatch("click");
  await sleep(30);
  assert.ok(/cycl|duplicat|skipped/i.test(r2.els["explorer-status"]!.textContent), `true cycle cut with notice: ${r2.els["explorer-status"]!.textContent}`);
  assert.ok(3 >= nodeSpans(r2).length, "cyclic nodes rendered once");
});

test("BF-BTEET F-15: countdown from validated timeout; invalid shows 0", { timeout: 60000 }, async () => {
  const cases: [string, unknown, string][] = [
    ["zero", 0, "0"], ["nan", Number.NaN, "0"], ["undefined", undefined, "0"], ["valid", 5000, "5"], ["neg", -5, "0"],
  ];
  for (const [name, timeoutMs, expected] of cases) {
    const r = await makeRenderer({});
    r.fireApproval({ id: "1", toolName: "multi_edit", toolClass: "write", args: { path: "A/B" }, summary: "s", timeoutMs });
    await sleep(10);
    const summary = r.els["approval-summary"]!.textContent;
    const m = summary.match(/Approve within (\d+)s/);
    assert.equal(m ? m[1] : null, expected, `${name}: countdown ${String(m ? m[1] : null)} == validated ${expected} (summary=${summary.slice(0, 140)})`);
  }
});

test("BF-BTEET F-7: label follows last answering provider on turn success", { timeout: 60000 }, async () => {
  const r = await makeRenderer({
    chatSend: async () => ({ providerText: "from-b", providerId: "spawn-codex", providerAnswered: true, steps: [], diagnostics: [] }),
  });
  assert.ok(r.els["provider-label"]!.textContent.includes("Claude"), `starts on A: ${r.els["provider-label"]!.textContent}`);
  r.els["chat-prompt"]!.value = "hi";
  await r.els["chat-send"]!.dispatch("click");
  await until(() => r.els["chat-send"]!.disabled === false && r.els["provider-label"]!.textContent.includes("Codex"));
  assert.ok(r.els["provider-label"]!.textContent.includes("Codex"), `label updated to answering provider B: ${r.els["provider-label"]!.textContent}`);
});

test("BF-BTEET F-1 runner spawn sanity: child pid tracked clean", { timeout: 60000 }, async () => {
  const dir = trackTmp();
  const cmd = makeFakeCli(dir, "fake.js");
  const provider = cliProvider(cmd, dir, "success", 5000);
  const turn = await provider.proposeTurn(turnInput);
  assert.equal(turn.text, "ok-reply");
  const pid = readPidFile(join(dir, "pid.txt"));
  assert.ok(pid !== null && !pidAlive(pid), "leader reaped after normal exit");
  void spawn;
});
