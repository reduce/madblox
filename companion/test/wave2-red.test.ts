import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { StudioMcpBroker } from "../src/broker";
import { runChatTurn, summarizeDiff, type ToolExecutor } from "../src/chatTurn";
import { startBrokerHttpServer } from "../src/httpServer";
import {
  FakeProvider,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  openAiCompatibleFromEnv,
  providerFromEnv,
  providerNotConfiguredDiagnostic,
  type AgentProvider,
  type FetchLike,
} from "../src/providers";

/**
 * Wave-2 RED (issue #3, AC-1..38 incl. ACB AC-21..38): headless legs not
 * covered by chat.test.ts / wave1-* tests. Fake executable provider CLIs,
 * a real local HTTP stub server, and a fake-DOM renderer harness.
 * LIVE legs are skipped with reasons (approvals OPEN-2(b)); stub legs of
 * the same ACs run and are reported distinctly. Spawned stub CLIs record
 * a pidfile; every test kills/reaps recorded pids in `finally`.
 */

const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");
const INDEX_HTML = join(__dirname, "..", "..", "renderer", "index.html");
const STUB_SERVER = join(__dirname, "stubMcp.js");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ cleanup
const recordedPids: number[] = [];
function killRecorded(): void {
  for (const pid of recordedPids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
  }
}
function tmpDir(): string { return mkdtempSync(join(tmpdir(), "w2red-")); }
function rmDir(dir: string): void { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
async function pidDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await sleep(20);
  }
  return false;
}

// ------------------------------------------------------------ fake CLI stubs
const FAKE_CLI = [
  "#!/usr/bin/env node",
  "const fs=require('fs');const mode=process.env.FAKECLI_MODE||'success';",
  "const pidfile=process.env.FAKECLI_PIDFILE;",
  "if(pidfile){try{fs.writeFileSync(pidfile,String(process.pid));}catch{}}",
  "if(process.argv.includes('--version')){process.stdout.write('fake-cli 1.0\\n');process.exit(0);}",
  "const partial=JSON.stringify({text:'partial reply',toolCalls:[{toolName:'multi_edit',args:{path:'x'}}]});",
  "switch(mode){",
  " case 'success': process.stdout.write(JSON.stringify({text:'fake reply',toolCalls:[{toolName:'script_read',args:{path:'x'}}]})+'\\n'); break;",
  " case 'nonzero': process.stderr.write('boom42 failure\\n'); process.exit(3);",
  " case 'malformed': process.stdout.write('not json at all\\nsecond garbage line\\n'); break;",
  " case 'signedout': process.stderr.write('Not logged in. 401: run `login` first (sign in to continue)\\n'); process.exit(1);",
  " case 'selfterm': fs.writeSync(1,partial); process.kill(process.pid,'SIGTERM'); setInterval(()=>{},1000); break;",
  " case 'hang': fs.writeSync(1,partial); setInterval(()=>{},1000); break;",
  " case 'ignoresigterm': process.on('SIGTERM',()=>{}); fs.writeSync(1,partial); setInterval(()=>{},1000); break;",
  " case 'stderrflood': fs.writeSync(2,'E'.repeat(200000)); fs.writeSync(1,partial); setInterval(()=>{},1000); break;",
  " default: process.stderr.write('unknown mode'); process.exit(9);",
  "}",
].join("\n");

function makeFakeCli(dir: string): { command: string; env: (m: string) => NodeJS.ProcessEnv } {
  const command = join(dir, "fake-cli");
  writeFileSync(command, FAKE_CLI);
  chmodSync(command, 0o755);
  const pidfile = join(dir, "fake.pid");
  const env = (mode: string): NodeJS.ProcessEnv => ({ ...process.env, FAKECLI_MODE: mode, FAKECLI_PIDFILE: pidfile });
  return { command, env };
}
function readPidfile(dir: string): number {
  const p = join(dir, "fake.pid");
  if (!existsSync(p)) return -1;
  const n = Number(readFileSync(p, "utf8").trim());
  if (Number.isFinite(n) && n > 0) recordedPids.push(n);
  return n;
}
function cliProvider(fake: { command: string; env: (m: string) => NodeJS.ProcessEnv }, kind: "claude_code" | "codex", mode: string, timeoutMs?: number): SpawnCliProvider {
  return new SpawnCliProvider({ kind, command: fake.command, env: fake.env(mode), ...(timeoutMs ? { timeoutMs } : {}) });
}
function countingExecutor(impl?: ToolExecutor): { executor: ToolExecutor; calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const executor: ToolExecutor = async (name, args) => {
    calls.push({ name, args });
    return impl ? impl(name, args) : "ok";
  };
  return { executor, calls };
}

// ------------------------------------------------------------- HTTP stub(s)
interface StubRequest { method: string; path: string; body: string; headers: IncomingMessage["headers"] }
interface StubServer { port: number; requests: StubRequest[]; close: () => Promise<void> }
async function startHttpStub(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<StubServer> {
  const requests: StubRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
    req.on("end", () => { requests.push({ method: req.method ?? "", path: req.url ?? "", body, headers: req.headers }); handler(req, res, body); });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { port, requests, close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => server.close(() => r())); } };
}
function jsonRes(res: ServerResponse, status: number, obj: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}
const CHAT_OK = { choices: [{ message: { content: "http reply", tool_calls: [{ name: "script_read", arguments: JSON.stringify({ path: "x" }) }] } }] };

// ---------------------------------------------------------------- fake DOM
class FakeText {
  textContent: string;
  className = "";
  children: unknown[] = [];
  constructor(t: string) { this.textContent = t; }
}
class FakeEl {
  tagName: string;
  children: Array<FakeEl | FakeText> = [];
  private ownText = "";
  className = "";
  disabled = false;
  value = "";
  selected = false;
  hidden = false;
  listeners = new Map<string, Array<(arg: unknown) => unknown>>();
  classList = {
    add: (c: string) => { if (!this.className.split(" ").includes(c)) this.className = (this.className + " " + c).trim(); },
    remove: (c: string) => { this.className = this.className.split(" ").filter((x) => x !== c).join(" "); },
    contains: (c: string) => this.className.split(" ").includes(c),
  };
  constructor(tag: string) { this.tagName = tag; }
  set textContent(v: string) { this.ownText = v; this.children = []; }
  get textContent(): string { return this.ownText + this.children.map((c) => String((c as FakeText).textContent ?? "")).join(""); }
  appendChild(c: FakeEl | FakeText): FakeEl | FakeText { this.children.push(c); return c; }
  replaceChildren(...cs: Array<FakeEl | FakeText>): void { this.ownText = ""; this.children = [...cs]; }
  addEventListener(ev: string, fn: (arg: unknown) => unknown): void { const a = this.listeners.get(ev) ?? []; a.push(fn); this.listeners.set(ev, a); }
}
async function settle(): Promise<void> { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); }
async function click(el: FakeEl): Promise<unknown> {
  if (el.disabled) return undefined; // browser semantics: disabled buttons do not fire click
  const fns = el.listeners.get("click") ?? [];
  let out: unknown;
  for (const fn of fns) out = await fn(undefined);
  return out;
}
interface BridgeOverrides {
  refresh?: () => Promise<Record<string, unknown>>;
  explorerTree?: () => Promise<unknown>;
  chatSend?: (payload: { prompt: string; selection: Array<{ ref: string; className?: string }> }) => Promise<unknown>;
  setApprovalMode?: (m: string) => Promise<unknown>;
  approvalDecision?: (id: string, allowed: boolean) => Promise<unknown>;
  onApprovalRequest?: (cb: (req: unknown) => void) => void;
  select?: (id: string) => Promise<unknown>;
}
function snap(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: "ready", helperPath: "/stub/StudioMCP", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, tools: [], toolsError: null, approvalMode: "read_only", ...over };
}
interface Renderer {
  byId: Map<string, FakeEl>;
  approvalCb: ((req: unknown) => void) | null;
}
async function loadRenderer(overrides: BridgeOverrides = {}): Promise<Renderer> {
  const state: Renderer = { byId: new Map(), approvalCb: null };
  const doc = {
    getElementById(id: string): FakeEl {
      let el = state.byId.get(id);
      if (!el) { el = new FakeEl("div"); if (id === "approval-prompt") el.hidden = true; state.byId.set(id, el); }
      return el;
    },
    createElement(tag: string): FakeEl { return new FakeEl(tag); },
    createTextNode(t: string): FakeText { return new FakeText(t); },
  };
  const bridge: Record<string, unknown> = {
    refresh: overrides.refresh ?? (async () => snap()),
    explorerTree: overrides.explorerTree ?? (async () => ({ tree: [], diagnostics: [] })),
    chatSend: overrides.chatSend ?? (async () => ({ providerText: "", steps: [], diagnostics: [] })),
    setApprovalMode: overrides.setApprovalMode ?? (async (m: string) => ({ ok: true, approvalMode: m })),
    approvalDecision: overrides.approvalDecision ?? (async () => ({ ok: true })),
    select: overrides.select ?? (async () => ({ ok: true, selectedStudioId: null, diagnostics: [] })),
    onApprovalRequest: overrides.onApprovalRequest ?? ((cb: (req: unknown) => void) => { state.approvalCb = cb; }),
  };
  const win = { madbloxBroker: bridge };
  runInContext(readFileSync(APP_JS, "utf8"), createContext({ document: doc, window: win, console, setTimeout, clearTimeout }), { filename: APP_JS });
  await settle();
  return state;
}
function walk(root: FakeEl, out: FakeEl[] = []): FakeEl[] {
  const stack: FakeEl[] = [root];
  const seen = new Set<FakeEl>();
  while (stack.length) {
    const el = stack.pop() as FakeEl;
    if (seen.has(el)) continue;
    seen.add(el); out.push(el);
    for (const c of el.children) if (c instanceof FakeEl) stack.push(c);
  }
  return out;
}
function allElements(r: Renderer): FakeEl[] {
  const out: FakeEl[] = [];
  for (const el of r.byId.values()) out.push(...walk(el));
  return out;
}
function findSpans(r: Renderer, needle: string): FakeEl[] {
  return allElements(r).filter((e) => e.tagName === "span" && e.textContent.includes(needle));
}
const TREE_SIMPLE = [
  { name: "ServerScriptService", ClassName: "ServerScriptService", children: [
    { name: "Hello", ClassName: "Script" },
    { name: "World", ClassName: "Script" },
  ] },
];

// ==================================================================== AC-1
test("AC-1: chat surface names current agent; probe ok for same provider", { timeout: 30000 }, async () => {
  const dir = tmpDir();
  try {
    const fake = makeFakeCli(dir);
    const r = await loadRenderer({ refresh: async () => snap({ providerId: "spawn-claude-code", providerLabel: "Claude Code" }) });
    const failures: string[] = [];
    const texts = allElements(r).map((e) => e.textContent);
    if (!texts.some((t) => /Claude Code/.test(t))) failures.push("no rendered element names the current agent 'Claude Code'");
    const p = providerFromEnv({ MADBLOX_PROVIDER_MODE: "claude_code", MADBLOX_CLAUDE_CMD: fake.command });
    assert.ok(p, "providerFromEnv resolves claude_code");
    assert.equal(p.id, "spawn-claude-code");
    const probe = await p.probe();
    if (!probe.ok) failures.push(`probe for configured provider not ok: ${probe.message}`);
    assert.deepEqual(failures, [], failures.join("; "));
  } finally { killRecorded(); rmDir(dir); }
});

// ==================================================================== AC-2
test("AC-2 stub legs: fake CLI executable turns (claude+codex) and local HTTP endpoint answer a prompt", { timeout: 30000 }, async () => {
  const dir = tmpDir();
  let stub: StubServer | null = null;
  try {
    const fake = makeFakeCli(dir);
    for (const kind of ["claude_code", "codex"] as const) {
      const { executor, calls } = countingExecutor();
      const result = await runChatTurn({
        prompt: "read x", selection: [], provider: cliProvider(fake, kind, "success"),
        gate: new ApprovalGate({ mode: "read_only" }), executor, availableTools: ["script_read"],
      });
      assert.equal(result.providerText, "fake reply", kind);
      assert.deepEqual(calls.map((c) => c.name), ["script_read"], kind);
      assert.equal(result.diagnostics.filter((d) => d.severity === "error").length, 0, kind);
    }
    stub = await startHttpStub((_req, res, body) => {
      const parsed = JSON.parse(body) as { model?: string; messages?: unknown[] };
      assert.ok(parsed.messages && parsed.messages.length > 0);
      jsonRes(res, 200, CHAT_OK);
    });
    const { executor, calls } = countingExecutor();
    const http = new OpenAiCompatibleProvider({
      baseUrl: `http://127.0.0.1:${stub.port}/v1`, model: "m1", apiKey: "secret-key-123",
    });
    assert.equal(http.id, "openai-compatible");
    const result = await runChatTurn({
      prompt: "read x", selection: [], provider: http,
      gate: new ApprovalGate({ mode: "read_only" }), executor, availableTools: ["script_read"],
    });
    assert.equal(result.providerText, "http reply");
    assert.deepEqual(calls.map((c) => c.name), ["script_read"]);
    const chatReq = stub.requests.find((q) => q.path.endsWith("/chat/completions"));
    assert.ok(chatReq, "endpoint received POST /chat/completions");
    assert.equal((JSON.parse(chatReq.body) as { model: string }).model, "m1");
    assert.equal(chatReq.headers.authorization, "Bearer secret-key-123", "key only as Authorization header");
    assert.ok(!JSON.stringify(result).includes("secret-key-123"), "key absent from result/log text");
  } finally { killRecorded(); if (stub) await stub.close(); rmDir(dir); }
});

test("AC-2 LIVE leg: real signed-in Claude Code / Codex turn", { skip: "LIVE legs BLOCKED/UNVERIFIED per approvals OPEN-2(b): real CLI sign-in state unavailable in this env; stub legs above run and are reported distinctly" }, async () => {});
test("AC-7 LIVE leg: real Explorer tree from live Studio", { skip: "LIVE leg BLOCKED/UNVERIFIED per OPEN-2(b): no live Studio entitlement in this env" }, async () => {});
test("AC-9 LIVE leg: real renamed/deleted node in Studio", { skip: "LIVE leg BLOCKED/UNVERIFIED per OPEN-2(b): stub stale-ref legs run headlessly" }, async () => {});
test("AC-20 LIVE leg: demo prompt -> approved change visible in a real place", { skip: "LIVE leg BLOCKED/UNVERIFIED per OPEN-2(b): real Studio demo unavailable; never faked" }, async () => {});
test("AC-22 LIVE leg: real signed-out CLI", { skip: "LIVE leg BLOCKED/UNVERIFIED per OPEN-2(b): real signed-out CLI unavailable; fake fixture leg runs headlessly" }, async () => {});
test("AC-29 LIVE leg: real huge tree in Studio", { skip: "LIVE leg BLOCKED/UNVERIFIED per OPEN-2(b): fake-DOM huge/deep/cyclic legs run headlessly" }, async () => {});

// ==================================================================== AC-3
test("AC-3: no provider configured refusal names all three remedies, sends nothing", { timeout: 30000 }, async () => {
  const diag = providerNotConfiguredDiagnostic();
  let chatCalls = 0;
  const r = await loadRenderer({
    chatSend: async () => { chatCalls++; return { providerText: "", steps: [], diagnostics: [diag] }; },
  });
  const promptEl = r.byId.get("chat-prompt") as FakeEl;
  const sendEl = r.byId.get("chat-send") as FakeEl;
  const statusEl = r.byId.get("chat-status") as FakeEl;
  promptEl.value = "hello";
  await click(sendEl);
  await settle();
  const failures: string[] = [];
  const text = statusEl.textContent;
  if (!/PROVIDER_NOT_CONFIGURED/.test(text)) failures.push(`status lacks PROVIDER_NOT_CONFIGURED: ${text}`);
  if (!/No chat provider configured/.test(text)) failures.push("status lacks 'No chat provider configured'");
  const hint = diag.hint + " " + diag.message;
  if (!/claude/i.test(hint) || !/install|sign in/i.test(hint)) failures.push(`hint omits install+sign-in Claude remedy: ${hint}`);
  if (!/codex/i.test(hint) || !/install|sign in/i.test(hint)) failures.push(`hint omits install+sign-in Codex remedy: ${hint}`);
  if (!/MADBLOX_PROVIDER_BASE_URL/.test(hint)) failures.push("hint omits MADBLOX_PROVIDER_BASE_URL remedy");
  if (chatCalls !== 1) failures.push(`renderer called chatSend ${chatCalls}x (main-side diagnostic expected once)`);
  if (sendEl.disabled) failures.push("Send still disabled after refusal");
  assert.deepEqual(failures, [], failures.join("; "));
});

// ==================================================================== AC-4
test("AC-4: fake CLI non-zero exit and hang fail structured, bounded, reaped, executor untouched", { timeout: 30000 }, async () => {
  const dir = tmpDir();
  try {
    const fake = makeFakeCli(dir);
    const failures: string[] = [];
    {
      const { executor, calls } = countingExecutor();
      const result = await runChatTurn({
        prompt: "p", selection: [], provider: cliProvider(fake, "claude_code", "nonzero"),
        gate: new ApprovalGate({ mode: "full_auto" }), executor,
      });
      const d = result.diagnostics.find((x) => x.code === "PROVIDER_TURN_FAILED");
      if (!d) failures.push("non-zero exit: no PROVIDER_TURN_FAILED");
      else if (!/boom42/.test(d.message) || !/fake-cli/.test(d.message)) failures.push(`non-zero exit cause not retained: ${d.message}`);
      if (calls.length) failures.push("non-zero exit: executor called");
    }
    {
      const { executor, calls } = countingExecutor();
      const t0 = Date.now();
      const result = await runChatTurn({
        prompt: "p", selection: [], provider: cliProvider(fake, "codex", "hang", 400),
        gate: new ApprovalGate({ mode: "full_auto" }), executor,
      });
      const elapsed = Date.now() - t0;
      if (elapsed > 4000) failures.push(`hang: settled in ${elapsed}ms (> timeout+slack)`);
      if (!result.diagnostics.some((x) => x.code === "PROVIDER_TURN_FAILED")) failures.push("hang: no PROVIDER_TURN_FAILED");
      if (calls.length) failures.push("hang: executor called");
      const pid = readPidfile(dir);
      if (pid > 0 && !(await pidDead(pid))) failures.push(`hang: child pid ${pid} orphaned`);
    }
    assert.deepEqual(failures, [], failures.join("; "));
  } finally { killRecorded(); rmDir(dir); }
});

test("AC-4/AC-26 edge: fake CLI malformed stdout completes text-only, invents no tool call", { timeout: 30000 }, async () => {
  const dir = tmpDir();
  try {
    const fake = makeFakeCli(dir);
    const { executor, calls } = countingExecutor();
    const result = await runChatTurn({
      prompt: "p", selection: [], provider: cliProvider(fake, "claude_code", "malformed"),
      gate: new ApprovalGate({ mode: "full_auto" }), executor,
    });
    assert.match(result.providerText, /not json at all/);
    assert.equal(result.steps.length, 0);
    assert.equal(calls.length, 0);
  } finally { killRecorded(); rmDir(dir); }
});

// ==================================================================== AC-5
test("AC-5: local HTTP stub unreachable/500/401/malformed/no-model all structured, executor untouched", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let closedPort = 0;
  {
    const s = await startHttpStub((_q, res) => jsonRes(res, 200, {}));
    closedPort = s.port;
    await s.close();
  }
  const unreachable = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${closedPort}/v1`, model: "m" });
  const uprobe = await unreachable.probe();
  if (uprobe.ok || uprobe.diagnostic?.code !== "PROVIDER_NOT_FOUND") failures.push(`unreachable probe: ${JSON.stringify(uprobe)}`);
  if (!/127\.0\.0\.1/.test(uprobe.diagnostic?.message ?? "")) failures.push("unreachable probe message lacks base URL");

  let mode: "models500" | "chat401" | "malformed" | "ok" = "models500";
  const stub = await startHttpStub((_req, res) => {
    if (mode === "models500") return jsonRes(res, 500, { error: "boom" });
    if (mode === "chat401") return jsonRes(res, 401, { error: "no" });
    if (mode === "malformed") { res.writeHead(200, { "content-type": "application/json" }); return res.end("garbage{{{"); }
    return jsonRes(res, 200, CHAT_OK);
  });
  try {
    const p = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${stub.port}/v1`, model: "m1" });
    const p500 = await p.probe();
    if (p500.ok || p500.diagnostic?.code !== "PROVIDER_PROBE_FAILED" || !/500/.test(p500.diagnostic?.message ?? "")) failures.push(`probe 500: ${JSON.stringify(p500.diagnostic)}`);
    mode = "chat401";
    const { executor, calls } = countingExecutor();
    const t401 = await runChatTurn({ prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "full_auto" }), executor });
    const d401 = t401.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
    if (!d401 || !/401/.test(d401.message)) failures.push(`turn 401: ${JSON.stringify(t401.diagnostics)}`);
    if (calls.length) failures.push("turn 401: executor called");
    mode = "malformed";
    const tm = await runChatTurn({ prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "full_auto" }), executor });
    if (tm.steps.length || calls.length) failures.push("malformed 200: invented/executed a tool call");
    const noModel = openAiCompatibleFromEnv({ MADBLOX_PROVIDER_BASE_URL: `http://127.0.0.1:${stub.port}/v1` });
    const tn = await runChatTurn({ prompt: "p", selection: [], provider: noModel, gate: new ApprovalGate({ mode: "full_auto" }), executor });
    const dn = tn.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
    if (!dn || !/MADBLOX_PROVIDER_MODEL/.test(dn.message)) failures.push(`no-model: ${JSON.stringify(tn.diagnostics)}`);
  } finally { await stub.close(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

// ==================================================================== AC-6
test("AC-6: approval mode shown by name/value in all modes; failed change reverts loudly", { timeout: 30000 }, async () => {
  const html = readFileSync(INDEX_HTML, "utf8");
  const failures: string[] = [];
  for (const label of ["Read-only (writes denied)", "Approve edits (prompt per write)", "Full-auto (apply without prompting)"]) {
    if (!html.includes(`>${label}<`)) failures.push(`index.html lacks exact label '${label}'`);
  }
  for (const m of ["read_only", "approve_edits", "full_auto"]) {
    const r = await loadRenderer({ refresh: async () => snap({ approvalMode: m }) });
    if ((r.byId.get("approval-mode") as FakeEl).value !== m) failures.push(`snapshot mode ${m} not reflected in select`);
  }
  const r = await loadRenderer({
    refresh: async () => snap({ approvalMode: "read_only" }),
    setApprovalMode: async () => { throw new Error("ipc down"); },
  });
  const modeEl = r.byId.get("approval-mode") as FakeEl;
  modeEl.value = "full_auto";
  for (const fn of modeEl.listeners.get("change") ?? []) await fn(undefined);
  await settle();
  if (modeEl.value !== "read_only") failures.push(`failed change did not revert (value=${modeEl.value})`);
  if (!/reverted/i.test((r.byId.get("chat-status") as FakeEl).textContent)) failures.push("failed change lacks revert status");
  assert.deepEqual(failures, [], failures.join("; "));
});

// ==================================================================== AC-7
test("AC-7 fake-DOM legs: nested/empty/malformed/parse-fallback render; failed reload retracts stale tree", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let treeImpl: () => Promise<unknown> = async () => ({ tree: TREE_SIMPLE, diagnostics: [] });
  const r = await loadRenderer({ explorerTree: () => treeImpl() });
  const refresh = r.byId.get("explorer-refresh") as FakeEl;
  const treeEl = r.byId.get("explorer-tree") as FakeEl;
  const statusEl = r.byId.get("explorer-status") as FakeEl;
  await click(refresh); await settle();
  for (const needle of ["ServerScriptService (ServerScriptService)", "Hello (Script)"]) {
    if (!findSpans(r, needle).length) failures.push(`nested node missing: ${needle}`);
  }
  treeImpl = async () => ({ tree: [], diagnostics: [] });
  await click(refresh); await settle();
  if (!/No Explorer tree reported \(open a place in Studio, then load again\)\./.test(treeEl.textContent)) failures.push(`empty tree text wrong: ${treeEl.textContent}`);
  if (!/No Explorer tree reported/.test(statusEl.textContent)) failures.push("empty tree status wrong");

  treeImpl = async () => ({ tree: [null, { name: "Hello", ClassName: "Script" }, "junk", 42], diagnostics: [] });
  await click(refresh); await settle();
  if (!findSpans(r, "Hello (Script)").length) failures.push("malformed-matrix: valid node missing");
  if (!/Skipped 3 malformed/.test(statusEl.textContent)) failures.push(`malformed status wrong: ${statusEl.textContent}`);

  treeImpl = async () => ({ tree: { content: [{ type: "text", text: "not json" }, { type: "text", text: JSON.stringify(TREE_SIMPLE) }] }, diagnostics: [] });
  await click(refresh); await settle();
  if (!findSpans(r, "Hello (Script)").length) failures.push("parse-fallback: later valid part did not load tree");
  if (!/parse failed|failed to parse/i.test(statusEl.textContent)) failures.push(`parse-fallback status wrong: ${statusEl.textContent}`);

  treeImpl = async () => { throw new Error("broker gone"); };
  await click(refresh); await settle();
  if (!/failed/i.test(statusEl.textContent)) failures.push("throwing reload: status does not name failure");
  if (findSpans(r, "Hello (Script)").length) failures.push("throwing reload: stale nodes still presented as current");
  assert.deepEqual(failures, [], failures.join("; "));
});

// ==================================================================== AC-8
test("AC-8: attach/detach Explorer items; 'nothing attached' explicit", { timeout: 30000 }, async () => {
  const r = await loadRenderer({ explorerTree: async () => ({ tree: TREE_SIMPLE, diagnostics: [] }) });
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  const attachedEl = r.byId.get("attached-selection") as FakeEl;
  const failures: string[] = [];
  if (attachedEl.textContent !== "No Explorer selection attached.") failures.push(`initial attached text: '${attachedEl.textContent}'`);
  const hello = findSpans(r, "Hello (Script)")[0] as FakeEl;
  const world = findSpans(r, "World (Script)")[0] as FakeEl;
  assert.ok(hello && world, "tree nodes rendered");
  await click(hello);
  if (attachedEl.textContent !== "Attached to next prompt: ServerScriptService/Hello") failures.push(`attach text: '${attachedEl.textContent}'`);
  if (!hello.classList.contains("attached")) failures.push("hello node lacks attached class");
  await click(world);
  if (!/ServerScriptService\/Hello, ServerScriptService\/World/.test(attachedEl.textContent)) failures.push(`multi-attach text: '${attachedEl.textContent}'`);
  await click(hello);
  if (attachedEl.textContent !== "Attached to next prompt: ServerScriptService/World") failures.push(`detach-one text: '${attachedEl.textContent}'`);
  await click(world);
  if (attachedEl.textContent !== "No Explorer selection attached.") failures.push(`detach-last text: '${attachedEl.textContent}'`);
  assert.deepEqual(failures, [], failures.join("; "));
});

// ==================================================================== AC-9
test("AC-9 stub legs: empty snapshot, failing-ref diagnostic continues, mid-send attach does not alter in-flight snapshot", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const empty = new FakeProvider([{ text: "ok", toolCalls: [] }]);
  const r0 = await runChatTurn({ prompt: "p", selection: [], provider: empty, gate: new ApprovalGate({ mode: "read_only" }), executor: async () => "ok" });
  if (empty.inputs[0]?.selectionRefs.length !== 0 || empty.inputs[0]?.contextText !== "") failures.push("empty selection: refs/context not empty");
  if (r0.providerText !== "ok") failures.push("empty selection: turn did not run");

  const staleExec: ToolExecutor = async (name, args) => {
    if (String(args.path).includes("Hello")) throw new Error("node gone");
    return "world-source";
  };
  const p2 = new FakeProvider([{ text: "ok2", toolCalls: [] }]);
  const r2 = await runChatTurn({
    prompt: "p", selection: [{ ref: "ServerScriptService/Hello", className: "Script" }],
    provider: p2, gate: new ApprovalGate({ mode: "read_only" }), executor: staleExec,
  });
  if (!r2.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_FAILED" && /Hello/.test(d.message))) failures.push("stale ref: no SELECTION_CONTEXT_FAILED naming ref");
  if (r2.providerText !== "ok2") failures.push("stale ref: turn did not continue");

  let release!: (v: unknown) => void;
  const gatePromise = new Promise<unknown>((res) => { release = res; });
  const captured: { selection?: Array<{ ref: string }> } = {};
  const r = await loadRenderer({
    explorerTree: async () => ({ tree: TREE_SIMPLE, diagnostics: [] }),
    chatSend: async (payload) => { captured.selection = payload.selection; await gatePromise; return { providerText: "done", steps: [], diagnostics: [] }; },
  });
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  await click(findSpans(r, "Hello (Script)")[0] as FakeEl);
  (r.byId.get("chat-prompt") as FakeEl).value = "describe it";
  void click(r.byId.get("chat-send") as FakeEl);
  await settle();
  await click(findSpans(r, "World (Script)")[0] as FakeEl); // mid-send attach
  release({ providerText: "done", steps: [], diagnostics: [] });
  await settle();
  const refs = (captured.selection ?? []).map((s: { ref: string }) => s.ref);
  if (JSON.stringify(refs) !== JSON.stringify(["ServerScriptService/Hello"])) failures.push(`mid-send snapshot altered: ${JSON.stringify(refs)}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-10
test("AC-10: prompt carries context; reply and attachment remain visible after turn", { timeout: 30000 }, async () => {
  const executor: ToolExecutor = async (name) => (name === "script_read" ? "stub source" : "inspected");
  const provider = new FakeProvider([{ text: "agent reply", toolCalls: [] }]);
  const turn = await runChatTurn({
    prompt: "describe it", selection: [{ ref: "ServerScriptService/Hello", className: "Script" }],
    provider, gate: new ApprovalGate({ mode: "read_only" }), executor,
  });
  assert.equal(turn.providerText, "agent reply");
  assert.equal(provider.inputs[0]?.prompt, "describe it");
  assert.deepEqual(provider.inputs[0]?.selectionRefs, ["ServerScriptService/Hello"]);
  assert.match(provider.inputs[0]?.contextText ?? "", /ServerScriptService\/Hello/);
  assert.match(provider.inputs[0]?.contextText ?? "", /script_read: stub source/);

  const r = await loadRenderer({
    explorerTree: async () => ({ tree: TREE_SIMPLE, diagnostics: [] }),
    chatSend: async () => ({ providerText: "agent reply", steps: [], diagnostics: [] }),
  });
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  await click(findSpans(r, "Hello (Script)")[0] as FakeEl);
  (r.byId.get("chat-prompt") as FakeEl).value = "change it";
  await click(r.byId.get("chat-send") as FakeEl); await settle();
  assert.match((r.byId.get("chat-log") as FakeEl).textContent, /agent reply/);
  assert.match((r.byId.get("attached-selection") as FakeEl).textContent, /Attached to next prompt: ServerScriptService\/Hello/);
  assert.match((r.byId.get("chat-status") as FakeEl).textContent, /Turn complete/);
});

// =================================================================== AC-11
test("AC-11: proposed change shows reviewable diff prompt before applying; malformed args still require decision", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const summary = summarizeDiff("multi_edit", { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] });
  const r = await loadRenderer({});
  assert.ok(r.approvalCb, "renderer registered onApprovalRequest");
  (r.approvalCb as (q: unknown) => void)({ id: "1", toolName: "multi_edit", toolClass: "write", summary, timeoutMs: 30000 });
  await settle();
  const promptEl = r.byId.get("approval-prompt") as FakeEl;
  const summaryEl = r.byId.get("approval-summary") as FakeEl;
  if (promptEl.hidden) failures.push("approval prompt stayed hidden");
  if (!/multi_edit \(write\)/.test(summaryEl.textContent)) failures.push(`prompt lacks tool/class: ${summaryEl.textContent}`);
  if (!/- edit: a/.test(summaryEl.textContent) || !/\+ edit: b/.test(summaryEl.textContent)) failures.push(`prompt lacks diff lines: ${summaryEl.textContent}`);
  if (!/\(Approve within 30s or it is denied\.\)/.test(summaryEl.textContent)) failures.push("prompt lacks timeout line");

  let consultations = 0;
  const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: {} }] }]);
  const { executor } = countingExecutor();
  const turn = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => { consultations++; return false; } }),
    executor,
  });
  if (consultations !== 1) failures.push(`malformed-args proposal consulted gate ${consultations}x (must require a decision)`);
  if (turn.steps[0]?.allowed !== false) failures.push("malformed-args denied proposal was not recorded denied");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-12
test("AC-12: approve applies exactly once; double-click refused; executor failure is TOOL_CALL_FAILED not success", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let decisions = 0;
  let release!: (v: unknown) => void;
  const deferred = new Promise<unknown>((res) => { release = res; });
  const r = await loadRenderer({
    approvalDecision: async () => { decisions++; return deferred; },
  });
  (r.approvalCb as (q: unknown) => void)({ id: "7", toolName: "multi_edit", toolClass: "write", summary: "s", timeoutMs: 30000 });
  await settle();
  const approveEl = r.byId.get("approval-approve") as FakeEl;
  const firstClick = click(approveEl);
  const secondClick = click(approveEl);
  await settle();
  if (decisions !== 1) failures.push(`double-click produced ${decisions} decisions (expected 1)`);
  release({ ok: true });
  await Promise.all([firstClick, secondClick]);
  await settle();
  if (!(r.byId.get("approval-prompt") as FakeEl).hidden) failures.push("prompt did not hide after approve");

  const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "x", edits: [] } }] }]);
  const failResult = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => true }),
    executor: async () => { throw new Error("studio exploded"); },
  });
  if (failResult.steps[0]?.allowed !== true) failures.push("executor-failure step not allowed:true");
  if (!failResult.diagnostics.some((d) => d.code === "TOOL_CALL_FAILED")) failures.push("executor failure lacks TOOL_CALL_FAILED");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-13
test("AC-13: deny in approve_edits leaves place unchanged, shows DENIED, later steps still process", { timeout: 30000 }, async () => {
  const { executor, calls } = countingExecutor();
  const provider = new FakeProvider([{
    text: "t",
    toolCalls: [
      { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } },
      { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
    ],
  }]);
  const turn = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => false }),
    executor,
  });
  assert.equal(turn.steps[0]?.allowed, false);
  assert.equal(turn.steps[0]?.diagnostic?.code, "TOOL_APPROVAL_DENIED");
  assert.match(turn.steps[0]?.diagnostic?.hint ?? "", /read-only inspection/);
  assert.deepEqual(calls.map((c) => c.name), ["script_read"], "write never executed; later read still ran");
  assert.equal(turn.steps[1]?.allowed, true);

  const r = await loadRenderer({ approvalDecision: async () => ({ ok: true }) });
  (r.approvalCb as (q: unknown) => void)({ id: "9", toolName: "multi_edit", toolClass: "write", summary: "s", timeoutMs: 30000 });
  await settle();
  await click(r.byId.get("approval-deny") as FakeEl); await settle();
  assert.ok((r.byId.get("approval-prompt") as FakeEl).hidden, "prompt hides after deny");
});

// =================================================================== AC-14
test("AC-14: timeout/no-callback/error deny at gate; stale prompt stays open refusing (OPEN-3(b))", { timeout: 30000 }, async () => {
  const slow = new ApprovalGate({ mode: "approve_edits", timeoutMs: 30, approve: () => new Promise<boolean>(() => undefined) });
  assert.equal((await slow.decide("multi_edit", {})).diagnostic?.code, "TOOL_APPROVAL_TIMEOUT");
  assert.equal((await new ApprovalGate({ mode: "approve_edits" }).decide("multi_edit", {})).diagnostic?.code, "TOOL_APPROVAL_UNAVAILABLE");
  const boom = new ApprovalGate({ mode: "approve_edits", approve: async () => { throw new Error("ui gone"); } });
  assert.equal((await boom.decide("multi_edit", {})).diagnostic?.code, "TOOL_APPROVAL_ERROR");

  const r = await loadRenderer({
    approvalDecision: async () => ({
      ok: false, code: "APPROVAL_STALE_OR_UNKNOWN",
      diagnostic: { code: "APPROVAL_STALE_OR_UNKNOWN", severity: "error", message: "stale", hint: "re-propose" },
    }),
  });
  (r.approvalCb as (q: unknown) => void)({ id: "dead", toolName: "multi_edit", toolClass: "write", summary: "s", timeoutMs: 30000 });
  await settle();
  await click(r.byId.get("approval-approve") as FakeEl); await settle();
  const failures: string[] = [];
  if ((r.byId.get("approval-prompt") as FakeEl).hidden) failures.push("stale-refused prompt closed (OPEN-3(b) requires it stays open refusing)");
  const status = (r.byId.get("chat-status") as FakeEl).textContent;
  if (!/APPROVAL_STALE_OR_UNKNOWN/.test(status) || !/still open/.test(status)) failures.push(`stale status wrong: ${status}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-16
test("AC-16: full-auto applies without prompting (callback never invoked, prompt never shown)", { timeout: 30000 }, async () => {
  let consulted = 0;
  const { executor, calls } = countingExecutor();
  const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "x", edits: [] } }] }]);
  const turn = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "full_auto", approve: async () => { consulted++; return true; } }),
    executor,
  });
  assert.equal(consulted, 0);
  assert.deepEqual(calls.map((c) => c.name), ["multi_edit"]);
  assert.equal(turn.steps[0]?.allowed, true);
  const r = await loadRenderer({});
  assert.ok((r.byId.get("approval-prompt") as FakeEl).hidden, "approval prompt hidden by default in renderer");
});

// =================================================================== AC-17
test("AC-17: mode switch governs next turn; pending decision survives switch to read_only", { timeout: 30000 }, async () => {
  const gate = new ApprovalGate({ mode: "read_only" });
  const { executor, calls } = countingExecutor();
  const mk = () => new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "x", edits: [] } }] }]);
  const first = await runChatTurn({ prompt: "p", selection: [], provider: mk(), gate, executor });
  assert.equal(first.steps[0]?.allowed, false);
  gate.setMode("full_auto");
  const second = await runChatTurn({ prompt: "p", selection: [], provider: mk(), gate, executor });
  assert.equal(second.steps[0]?.allowed, true);
  assert.equal(calls.length, 1);

  let answer!: (v: boolean) => void;
  const pending = new ApprovalGate({
    mode: "approve_edits", timeoutMs: 5000,
    approve: () => new Promise<boolean>((res) => { answer = res; }),
  });
  const decisionPromise = pending.decide("multi_edit", { path: "x" });
  await settle();
  pending.setMode("read_only");
  answer(true);
  const decision = await decisionPromise;
  assert.equal(decision.allowed, true, "pending captured approve_edits rules survive switch");
  assert.equal(decision.mode, "approve_edits");
});

// =================================================================== AC-18
test("AC-18 renderer legs: Send disabled during flight (one chatSend); queued approvals counted and advanced FIFO", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let sendCalls = 0;
  let release!: (v: unknown) => void;
  const deferred = new Promise<unknown>((res) => { release = res; });
  const r = await loadRenderer({
    chatSend: async () => { sendCalls++; return deferred; },
    approvalDecision: async () => ({ ok: true }),
  });
  (r.byId.get("chat-prompt") as FakeEl).value = "hi";
  const sendEl = r.byId.get("chat-send") as FakeEl;
  void click(sendEl);
  await settle();
  if (!sendEl.disabled) failures.push("Send not disabled during flight");
  await click(sendEl); // disabled: browser semantics no-op
  if (sendCalls !== 1) failures.push(`double-send produced ${sendCalls} chatSend calls`);
  release({ providerText: "done", steps: [], diagnostics: [] });
  await settle();
  if (sendEl.disabled) failures.push("Send not re-enabled after settle");

  (r.approvalCb as (q: unknown) => void)({ id: "1", toolName: "multi_edit", toolClass: "write", summary: "first", timeoutMs: 30000 });
  (r.approvalCb as (q: unknown) => void)({ id: "2", toolName: "execute_luau", toolClass: "write", summary: "second", timeoutMs: 30000 });
  await settle();
  const summaryEl = r.byId.get("approval-summary") as FakeEl;
  if (!/\(1 more approval\(s\) queued\)/.test(summaryEl.textContent)) failures.push(`queue count missing: ${summaryEl.textContent}`);
  await click(r.byId.get("approval-approve") as FakeEl); await settle();
  if (!/execute_luau/.test(summaryEl.textContent)) failures.push(`queue did not advance FIFO: ${summaryEl.textContent}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-19
test("AC-19: Explorer nodes keyboard-operable (focusable + Enter/Space), native controls intact", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const r = await loadRenderer({ explorerTree: async () => ({ tree: TREE_SIMPLE, diagnostics: [] }) });
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  const node = findSpans(r, "Hello (Script)")[0] as FakeEl;
  assert.ok(node, "explorer node rendered");
  const tabIndex = (node as unknown as { tabIndex?: unknown }).tabIndex;
  if (typeof tabIndex !== "number" || tabIndex < 0) failures.push("explorer node is not focusable (no tabindex >= 0)");
  if (!(node.listeners.get("keydown") ?? []).length) failures.push("explorer node has no keydown (Enter/Space) handler");
  const html = readFileSync(INDEX_HTML, "utf8");
  for (const id of ["approval-mode", "explorer-refresh", "chat-prompt", "chat-send", "approval-approve", "approval-deny"]) {
    if (!html.includes(`id="${id}"`)) failures.push(`index.html lacks native control #${id}`);
  }
  if (!/aria-live="polite"/.test(html)) failures.push("chat log lacks aria-live");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-21
test("AC-21: CLI killed mid-turn (self-SIGTERM, SIGTERM-ignoring+timeout SIGKILL, stderr flood): partial discarded, reaped, structured fail", { timeout: 60000 }, async () => {
  const dir = tmpDir();
  try {
    const fake = makeFakeCli(dir);
    const failures: string[] = [];
    const legs: Array<{ mode: string; timeoutMs: number }> = [
      { mode: "selfterm", timeoutMs: 5000 },
      { mode: "ignoresigterm", timeoutMs: 400 },
      { mode: "stderrflood", timeoutMs: 400 },
    ];
    for (const leg of legs) {
      const { executor, calls } = countingExecutor();
      const t0 = Date.now();
      const result = await runChatTurn({
        prompt: "p", selection: [], provider: cliProvider(fake, "claude_code", leg.mode, leg.timeoutMs),
        gate: new ApprovalGate({ mode: "full_auto" }), executor,
      });
      const elapsed = Date.now() - t0;
      if (elapsed > leg.timeoutMs + 4000) failures.push(`${leg.mode}: settled in ${elapsed}ms past deadline+slack`);
      if (result.providerText !== "") failures.push(`${leg.mode}: partial pre-kill output shown as reply ('${result.providerText}')`);
      if (result.steps.length || calls.length) failures.push(`${leg.mode}: tool executed from pre-kill output`);
      if (!result.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED")) failures.push(`${leg.mode}: no PROVIDER_TURN_FAILED`);
      const pid = readPidfile(dir);
      if (pid > 0 && !(await pidDead(pid))) failures.push(`${leg.mode}: child pid ${pid} orphaned/zombie`);
    }
    const after = await runChatTurn({
      prompt: "p", selection: [], provider: cliProvider(fake, "codex", "success"),
      gate: new ApprovalGate({ mode: "read_only" }), executor: async () => "ok",
    });
    if (after.providerText !== "fake reply") failures.push("following prompt on fresh stub did not succeed (lock/child leaked)");
    assert.deepEqual(failures, [], failures.join("; "));
  } finally { killRecorded(); rmDir(dir); }
});

// =================================================================== AC-22
test("AC-22 probe leg: present-but-signed-out fixture distinguished from missing (auth-aware probe)", { timeout: 30000 }, async () => {
  const dir = tmpDir();
  try {
    const fake = makeFakeCli(dir);
    const failures: string[] = [];
    const missing = new SpawnCliProvider({ kind: "codex", command: "/nonexistent/madblox-no-such-cli" });
    const mp = await missing.probe();
    if (mp.ok || mp.diagnostic?.code !== "PROVIDER_NOT_FOUND") failures.push(`missing binary probe: ${JSON.stringify(mp)}`);
    const signedOut = cliProvider(fake, "claude_code", "signedout");
    const sp = await signedOut.probe();
    if (sp.ok) failures.push(`signed-out fixture probe reports ready-for-turns on --version alone: ${JSON.stringify(sp)}`);
    const text = `${sp.message} ${sp.diagnostic?.code ?? ""} ${sp.diagnostic?.message ?? ""} ${sp.diagnostic?.hint ?? ""}`;
    if (sp.diagnostic?.code === "PROVIDER_NOT_FOUND") failures.push("signed-out probe coded PROVIDER_NOT_FOUND (install remedy for a present binary)");
    if (!/sign in|logged in|login/i.test(text)) failures.push(`signed-out probe does not name sign-in remedy: ${text}`);
    assert.deepEqual(failures, [], failures.join("; "));
  } finally { killRecorded(); rmDir(dir); }
});

test("AC-22 turn leg: signed-out turn failure names sign-in, never install, executor untouched", { timeout: 30000 }, async () => {
  const dir = tmpDir();
  try {
    const fake = makeFakeCli(dir);
    const { executor, calls } = countingExecutor();
    const result = await runChatTurn({
      prompt: "p", selection: [], provider: cliProvider(fake, "codex", "signedout"),
      gate: new ApprovalGate({ mode: "full_auto" }), executor,
    });
    const d = result.diagnostics.find((x) => x.code === "PROVIDER_TURN_FAILED");
    assert.ok(d, "structured turn failure");
    const text = `${d.message} ${d.hint}`;
    const failures: string[] = [];
    if (!/sign in|logged in|login/i.test(text)) failures.push(`turn failure does not name sign-in: ${text}`);
    if (/install/i.test(text) && !/sign in|logged in|login/i.test(text)) failures.push("turn failure advises install for a present binary");
    if (calls.length) failures.push("executor called on signed-out turn");
    assert.deepEqual(failures, [], failures.join("; "));
  } finally { killRecorded(); rmDir(dir); }
});

// =================================================================== AC-23
test("AC-23: DNS/TLS/malformed-URL failures distinct, correctly remedied, API key never leaks", { timeout: 30000 }, async () => {
  const KEY = "sk-secret-do-not-leak";
  const failures: string[] = [];
  const mkErrFetch = (code: string, message: string): FetchLike => async () => {
    const e = new Error(message) as Error & { code?: string };
    e.code = code;
    throw e;
  };
  const legs = [
    { name: "dns", fetch: mkErrFetch("ENOTFOUND", "getaddrinfo ENOTFOUND local.invalid"), baseUrl: "http://local.invalid:9/v1", cause: /DNS|ENOTFOUND|getaddrinfo/i, wrongRemedy: /start your local endpoint/i },
    { name: "tls", fetch: mkErrFetch("CERT_SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate"), baseUrl: "https://127.0.0.1:9/v1", cause: /TLS|cert/i, wrongRemedy: /start your local endpoint/i },
  ];
  const seenHints = new Set<string>();
  for (const leg of legs) {
    const p = new OpenAiCompatibleProvider({ baseUrl: leg.baseUrl, apiKey: KEY, model: "m", fetchImpl: leg.fetch });
    const probe = await p.probe();
    const text = `${probe.message} ${probe.diagnostic?.message ?? ""} ${probe.diagnostic?.hint ?? ""}`;
    seenHints.add(probe.diagnostic?.hint ?? "");
    if (!leg.cause.test(text)) failures.push(`${leg.name}: cause class not named: ${text}`);
    if (leg.wrongRemedy.test(probe.diagnostic?.hint ?? "")) failures.push(`${leg.name}: wrong remedy (start endpoint) for non-start fault: ${probe.diagnostic?.hint}`);
    if (text.includes(KEY)) failures.push(`${leg.name}: API key leaked into probe text`);
    const turn = await runChatTurn({
      prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "full_auto" }),
      executor: async () => { failures.push(`${leg.name}: executor called`); return "x"; },
    }).catch((e: unknown) => { failures.push(`${leg.name}: unstructured throw ${String(e)}`); return null; });
    if (turn && JSON.stringify(turn).includes(KEY)) failures.push(`${leg.name}: API key leaked into turn result`);
  }
  if (seenHints.size < 2) failures.push(`dns/tls hints collapsed to one generic remedy (${[...seenHints].join(" | ")})`);
  const bad = new OpenAiCompatibleProvider({ baseUrl: "not-a-url", apiKey: KEY, model: "m" });
  const badProbe = await bad.probe();
  const badText = `${badProbe.message} ${badProbe.diagnostic?.message ?? ""} ${badProbe.diagnostic?.hint ?? ""}`;
  if (!/invalid|malformed|base url/i.test(badText) || badProbe.diagnostic?.code === "PROVIDER_NOT_FOUND") failures.push(`malformed base URL not named distinctly: ${JSON.stringify(badProbe.diagnostic)}`);
  if (badText.includes(KEY)) failures.push("malformed URL leg leaked API key");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-24
test("AC-24: 429/503 name status+Retry-After, exactly one request, truthful hint; 401 names credentials fix", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let status = 429;
  let retryAfter: string | null = "7";
  const stub = await startHttpStub((_req, res) => {
    const headers: Record<string, string> = {};
    if (retryAfter) headers["retry-after"] = retryAfter;
    jsonRes(res, status, { error: "x" }, headers);
  });
  try {
    const p = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${stub.port}/v1`, model: "m1" });
    const legs: Array<{ name: string; status: number; retryAfter: string | null; expectRetry: boolean }> = [
      { name: "429+Retry-After:7", status: 429, retryAfter: "7", expectRetry: true },
      { name: "429 no header", status: 429, retryAfter: null, expectRetry: false },
      { name: "503+Retry-After:3", status: 503, retryAfter: "3", expectRetry: true },
      { name: "401 contrast", status: 401, retryAfter: null, expectRetry: false },
    ];
    for (const leg of legs) {
      status = leg.status; retryAfter = leg.retryAfter;
      const before = stub.requests.length;
      const { executor, calls } = countingExecutor();
      const result = await runChatTurn({ prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "full_auto" }), executor });
      const count = stub.requests.length - before;
      if (count !== 1) failures.push(`${leg.name}: ${count} endpoint requests (retry storm / dropped)`);
      const d = result.diagnostics.find((x) => x.code === "PROVIDER_TURN_FAILED");
      const text = `${d?.message ?? ""} ${d?.hint ?? ""}`;
      if (!d || !new RegExp(String(leg.status)).test(text)) failures.push(`${leg.name}: status not named: ${text}`);
      if (leg.expectRetry && !new RegExp(`retry-after[^0-9]*${leg.retryAfter}`, "i").test(text)) failures.push(`${leg.name}: Retry-After ${leg.retryAfter} dropped: ${text}`);
      if (calls.length) failures.push(`${leg.name}: executor called`);
    }
    status = 429; retryAfter = "7";
    const before = stub.requests.length;
    const probe = await p.probe();
    if (stub.requests.length - before !== 1) failures.push("probe 429: request count != 1");
    const ptext = `${probe.diagnostic?.message ?? ""} ${probe.diagnostic?.hint ?? ""}`;
    if (!/429/.test(ptext) || !/retry-after[^0-9]*7/i.test(ptext)) failures.push(`probe 429 lacks status/Retry-After: ${ptext}`);
  } finally { await stub.close(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-25
test("AC-25: slow-drip body aborted at deadline naming ms, partial discarded; in-deadline contrast completes", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let dripTimer: NodeJS.Timeout | null = null;
  const stub = await startHttpStub((req, res) => {
    if (req.url?.endsWith("/models")) return jsonRes(res, 200, { data: [{ id: "m1" }] });
    if (req.headers["x-mode"] === "fast") return jsonRes(res, 200, CHAT_OK);
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"choices":[{"message":{"content":"partial');
    dripTimer = setInterval(() => { try { res.write("x"); } catch { /* closed */ } }, 100);
    res.on("close", () => { if (dripTimer) clearInterval(dripTimer); });
  });
  try {
    const p = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${stub.port}/v1`, model: "m1", timeoutMs: 300 });
    const { executor, calls } = countingExecutor();
    const t0 = Date.now();
    const result = await runChatTurn({ prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "full_auto" }), executor });
    const elapsed = Date.now() - t0;
    if (elapsed > 3000) failures.push(`slow-drip: settled in ${elapsed}ms past deadline+slack`);
    if (result.providerText !== "" || result.steps.length || calls.length) failures.push("slow-drip: partial body completed the turn / executed");
    const d = result.diagnostics.find((x) => x.code === "PROVIDER_TURN_FAILED");
    const text = `${d?.message ?? ""} ${d?.hint ?? ""}`;
    if (!d) failures.push("slow-drip: no structured timeout failure");
    else if (!/300|timeout|timed out|deadline/i.test(text)) failures.push(`slow-drip: failure does not name deadline ms: ${text}`);
  } finally { if (dripTimer) clearInterval(dripTimer); await stub.close(); }
  const fast = await startHttpStub((_req, res) => jsonRes(res, 200, CHAT_OK));
  try {
    const p = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${fast.port}/v1`, model: "m1", timeoutMs: 2000 });
    const t0 = Date.now();
    const result = await runChatTurn({ prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "read_only" }), executor: async () => "ok" });
    if (result.providerText !== "http reply") failures.push(`in-deadline contrast did not complete: ${JSON.stringify(result.diagnostics)}`);
    if (Date.now() - t0 > 2000) failures.push("in-deadline contrast too slow");
  } finally { await fast.close(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-26
test("AC-26: malformed choice shapes never invent tool calls or throw unstructured", { timeout: 30000 }, async () => {
  const shapes: Array<{ name: string; body: string }> = [
    { name: "choices:[]", body: JSON.stringify({ choices: [] }) },
    { name: "top-level array", body: JSON.stringify([{ choices: [{ message: { content: "x" } }] }]) },
    { name: "content object", body: JSON.stringify({ choices: [{ message: { content: { text: "x" } } }] }) },
    { name: "content array", body: JSON.stringify({ choices: [{ message: { content: ["x"] } }] }) },
    { name: "tool_calls non-JSON arguments", body: JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ name: "multi_edit", arguments: "not json{" }] } }] }) },
    { name: "truncated JSON", body: '{"choices":[{"message":{"content":"abc' },
  ];
  const failures: string[] = [];
  const stub = await startHttpStub((_req, res, body) => {
    void body;
    const current = shapes[stubIndex];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(current.body);
  });
  let stubIndex = 0;
  try {
    for (let i = 0; i < shapes.length; i++) {
      stubIndex = i;
      const p = new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${stub.port}/v1`, model: "m1" });
      const { executor, calls } = countingExecutor();
      let result;
      try {
        result = await runChatTurn({ prompt: "p", selection: [], provider: p, gate: new ApprovalGate({ mode: "read_only" }), executor });
      } catch (e) {
        failures.push(`${shapes[i].name}: unstructured throw ${String(e)}`);
        continue;
      }
      if (calls.length) failures.push(`${shapes[i].name}: executor called ${calls.map((c) => c.name).join(",")}`);
      const allowed = result.steps.filter((s) => s.allowed).length;
      if (allowed) failures.push(`${shapes[i].name}: a tool call was allowed/executed`);
    }
  } finally { await stub.close(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-27
test("AC-27: empty/whitespace/unoffered model refused by name before dispatch; offered model sends", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let modelsBody: unknown = { data: [{ id: "real-model" }] };
  const stub = await startHttpStub((req, res, body) => {
    if (req.url?.endsWith("/models")) return jsonRes(res, 200, modelsBody);
    const parsed = JSON.parse(body) as { model?: string };
    if (parsed.model !== "real-model") return jsonRes(res, 400, { error: { message: "vendor opaque model error" } });
    return jsonRes(res, 200, CHAT_OK);
  });
  try {
    const base = `http://127.0.0.1:${stub.port}/v1`;
    const chatCount = () => stub.requests.filter((q) => q.path.endsWith("/chat/completions")).length;
    const ws = new OpenAiCompatibleProvider({ baseUrl: base, model: "   " });
    let before = chatCount();
    let threw = "";
    try { await ws.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { threw = String(e); }
    if (chatCount() !== before) failures.push("whitespace model was SENT to endpoint");
    if (!/MADBLOX_PROVIDER_MODEL/.test(threw)) failures.push(`whitespace model not refused naming env: ${threw}`);

    const nope = new OpenAiCompatibleProvider({ baseUrl: base, model: "nope-model" });
    before = chatCount();
    let nopeErr = "";
    try { await nope.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { nopeErr = String(e); }
    if (!/nope-model/.test(nopeErr)) failures.push(`unoffered model error does not name configured id: ${nopeErr}`);
    if (!/not offered|does not offer|not available|offered/i.test(nopeErr)) failures.push(`unoffered model error does not say endpoint does not offer it: ${nopeErr}`);
    void before;

    modelsBody = { data: [] };
    const realButEmptyList = new OpenAiCompatibleProvider({ baseUrl: base, model: "real-model" });
    before = chatCount();
    let emptyErr = "";
    let emptyResult: unknown = null;
    try { emptyResult = await realButEmptyList.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { emptyErr = String(e); }
    if (chatCount() !== before) failures.push("empty /models list: turn still dispatched to /chat/completions");
    if (!/real-model/.test(emptyErr) || !/not offered|does not offer|offered/i.test(emptyErr)) failures.push(`empty list not refused by name: err='${emptyErr}' result=${JSON.stringify(emptyResult)}`);

    modelsBody = { data: [{ id: "real-model" }] };
    const good = new OpenAiCompatibleProvider({ baseUrl: base, model: "real-model" });
    const ok = await good.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
    if (ok.text !== "http reply") failures.push("contrast offered model did not send normally");
  } finally { await stub.close(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-28
test("AC-28: deleted selection excluded at send and named; good ref survives (stub broker legs)", { timeout: 30000 }, async () => {
  const executor: ToolExecutor = async (name, args) => {
    if (String(args.path).includes("Hello")) throw new Error("gone");
    return `ok:${name}`;
  };
  const provider = new FakeProvider([{ text: "t", toolCalls: [] }]);
  const result = await runChatTurn({
    prompt: "p",
    selection: [
      { ref: "ServerScriptService/Hello", className: "Script" },
      { ref: "ServerScriptService/World", className: "Script" },
    ],
    provider, gate: new ApprovalGate({ mode: "read_only" }), executor,
  });
  const failures: string[] = [];
  const refs = provider.inputs[0]?.selectionRefs ?? [];
  if (refs.includes("ServerScriptService/Hello")) failures.push(`stale Hello still in selectionRefs sent to provider: ${JSON.stringify(refs)}`);
  if (!refs.includes("ServerScriptService/World")) failures.push("good ref World dropped with the bad one");
  if (/^- ServerScriptService\/Hello/m.test(provider.inputs[0]?.contextText ?? "")) failures.push("contextText still presents Hello context header as sent");
  if (!result.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_FAILED" && /Hello/.test(d.message))) failures.push("stale Hello not visibly named in diagnostics");
  if (!/World/.test(provider.inputs[0]?.contextText ?? "")) failures.push("World context missing");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-29
test("AC-29 fake-DOM: 5000-node and 300-deep trees bounded (all rendered or notice), last node attachable", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const flat = Array.from({ length: 5000 }, (_, i) => ({ name: `n${i}`, ClassName: "Part" }));
  let treeImpl: () => Promise<unknown> = async () => ({ tree: flat, diagnostics: [] });
  const r = await loadRenderer({ explorerTree: () => treeImpl() });
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  const spans = allElements(r).filter((e) => e.tagName === "span" && e.className.includes("explorer-node"));
  const notice = /shown|truncat|more exist|of 5000|5000/.test((r.byId.get("explorer-status") as FakeEl).textContent);
  if (spans.length !== 5000 && !notice) failures.push(`flat tree: rendered ${spans.length}/5000 with no truncation notice`);
  const last = spans.find((s) => s.textContent.startsWith("n4999"));
  if (last) {
    await click(last);
    if (!/n4999/.test((r.byId.get("attached-selection") as FakeEl).textContent)) failures.push("last rendered node not attachable");
  } else if (spans.length === 5000) failures.push("last node missing from full render");

  let deep: Record<string, unknown> = { name: "d300", ClassName: "Part" };
  for (let i = 299; i >= 1; i--) deep = { name: `d${i}`, ClassName: "Part", children: [deep] };
  treeImpl = async () => ({ tree: [deep], diagnostics: [] });
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  if (!findSpans(r, "d300").length) failures.push("deepest (300) node did not render and no depth-cut notice");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("AC-29 fake-DOM: cyclic payload terminates with cyclic-skipped notice, no repeated subtree", { timeout: 30000 }, async () => {
  const a: Record<string, unknown> = { name: "A", ClassName: "Part" };
  const b: Record<string, unknown> = { name: "B", ClassName: "Part", children: [a] };
  a.children = [b];
  const r = await loadRenderer({ explorerTree: async () => ({ tree: [a], diagnostics: [] }) });
  const t0 = Date.now();
  await click(r.byId.get("explorer-refresh") as FakeEl); await settle();
  const failures: string[] = [];
  if (Date.now() - t0 > 10000) failures.push("cyclic load did not terminate promptly");
  const status = (r.byId.get("explorer-status") as FakeEl).textContent;
  if (!/cycl/i.test(status)) failures.push(`no cyclic/duplicated-skipped notice; status='${status}'`);
  const aSpans = findSpans(r, "A (Part)").length;
  if (aSpans > 3) failures.push(`cyclic subtree repeated ${aSpans}x`);
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-30
test("AC-30: control/bidi/markup payloads inert in diff+log (escaped), executor bytes byte-identical on approve", { timeout: 30000 }, async () => {
  const payload = "\u001b[31mRED\u001b[0m\rOVERWRITTEN\nmulti_edit (write) \u2014 applied\u202E <script>alert(1)</script> <img src=x onerror=alert(1)>";
  const failures: string[] = [];
  let receivedArgs: Record<string, unknown> | null = null;
  const provider = new FakeProvider([{
    text: payload,
    toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: payload, newText: payload }] } }],
  }]);
  const turn = await runChatTurn({
    prompt: "p", selection: [], provider,
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => true }),
    executor: async (_name, args) => { receivedArgs = args; return "applied"; },
  });
  const summary = turn.steps[0]?.summary ?? "";
  if (/[\u001b\r\u0000-\u0008\u000b\u000c\u202e]/.test(summary)) failures.push(`diff summary carries raw ANSI/CR/bidi controls: ${JSON.stringify(summary.slice(0, 200))}`);
  const edits = (receivedArgs as { edits?: Array<{ oldText?: string; newText?: string }> } | null)?.edits;
  if (!edits || edits[0]?.oldText !== payload || edits[0]?.newText !== payload) failures.push("executor did not receive byte-identical args");

  const r = await loadRenderer({
    chatSend: async () => ({
      providerText: payload,
      steps: [{ toolName: "multi_edit", toolClass: "write", allowed: true, summary }],
      diagnostics: [],
    }),
  });
  (r.byId.get("chat-prompt") as FakeEl).value = "go";
  await click(r.byId.get("chat-send") as FakeEl); await settle();
  const logEl = r.byId.get("chat-log") as FakeEl;
  const tags = allElements(r).map((e) => e.tagName.toLowerCase());
  if (tags.includes("script") || tags.includes("img")) failures.push("payload created script/img elements in fake DOM");
  const stepEls = walk(logEl).filter((e) => e.className.includes("chat-step"));
  if (stepEls.length !== 1) failures.push(`forged newline created ${stepEls.length} chat steps (expected 1)`);
  if (/[\u001b\r\u202e]/.test(logEl.textContent)) failures.push("chat log carries raw ANSI/CR/bidi controls");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-31
test("AC-31 (narrowed OPEN-3(b)): late decision never double-applies; exactly one outcome under timeout race", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  for (let iter = 0; iter < 5; iter++) {
    let answerLate!: (v: boolean) => void;
    const gate = new ApprovalGate({
      mode: "approve_edits", timeoutMs: 30,
      approve: () => new Promise<boolean>((res) => { answerLate = res; }),
    });
    const { executor, calls } = countingExecutor();
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "x", edits: [] } }] }]);
    const turnPromise = runChatTurn({ prompt: "p", selection: [], provider, gate, executor });
    await sleep(80); // gate timeout fires first
    answerLate(true); // late approve must never apply
    const turn = await turnPromise;
    const applied = calls.filter((c) => c.name === "multi_edit").length;
    if (applied > 1) failures.push(`iter${iter}: applied ${applied}x`);
    if (applied === 1 && turn.steps[0]?.allowed !== true) failures.push(`iter${iter}: applied but step not allowed`);
    if (applied === 0 && !turn.diagnostics.some((d) => d.code === "TOOL_APPROVAL_TIMEOUT")) failures.push(`iter${iter}: timeout outcome not recorded exactly once: ${JSON.stringify(turn.diagnostics.map((d) => d.code))}`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-32
test("AC-32: target changed since proposal => stale approval applies nothing; untouched control applies once", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let place = "a";
  const staleProvider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
  const { executor, calls } = countingExecutor(async () => { place = "b"; return "applied"; });
  const staleTurn = await runChatTurn({
    prompt: "p", selection: [], provider: staleProvider,
    gate: new ApprovalGate({
      mode: "approve_edits",
      approve: async () => { place = "human edit"; return true; }, // human edits between proposal and approval
    }),
    executor,
  });
  if (calls.length !== 0) failures.push(`stale target: executor write count ${calls.length} (must be 0)`);
  if (!staleTurn.diagnostics.some((d) => /STALE/i.test(d.code) && /Hello|changed/i.test(d.message))) failures.push(`stale target: no stale-code diagnostic naming target: ${JSON.stringify(staleTurn.diagnostics)}`);
  if (place !== "human edit") failures.push(`stale target: human edit overwritten (place='${place}')`);

  place = "a";
  const okProvider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
  const ok = countingExecutor(async () => { place = "b"; return "applied"; });
  const okTurn = await runChatTurn({
    prompt: "p", selection: [], provider: okProvider,
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => true }),
    executor: ok.executor,
  });
  if (ok.calls.length !== 1 || okTurn.steps[0]?.allowed !== true) failures.push("control leg: fresh proposal did not apply exactly once");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-33
test("AC-33: provider/mode switched mid-flight keeps in-flight owner; pending prompt stays decidable, never auto-applied", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let releaseTurn!: (v: { text: string; toolCalls: [] }) => void;
  const providerA: AgentProvider = {
    id: "spawn-claude-code",
    probe: async () => ({ ok: true, message: "a" }),
    proposeTurn: () => new Promise((res) => { releaseTurn = res; }),
  };
  const inFlight = runChatTurn({
    prompt: "p", selection: [], provider: providerA,
    gate: new ApprovalGate({ mode: "read_only" }), executor: async () => "ok",
  });
  await settle();
  const providerB = new FakeProvider([{ text: "from-B", toolCalls: [] }]);
  releaseTurn({ text: "from-A", toolCalls: [] });
  const first = await inFlight;
  if (first.providerText !== "from-A") failures.push(`in-flight reply misattributed: '${first.providerText}'`);
  const second = await runChatTurn({
    prompt: "p2", selection: [], provider: providerB,
    gate: new ApprovalGate({ mode: "read_only" }), executor: async () => "ok",
  });
  if (second.providerText !== "from-B") failures.push("next prompt did not go to new provider");

  let answer!: (v: boolean) => void;
  const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 5000, approve: () => new Promise<boolean>((res) => { answer = res; }) });
  const { executor, calls } = countingExecutor();
  const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "x", edits: [] } }] }]);
  const pendingTurn = runChatTurn({ prompt: "p", selection: [], provider, gate, executor });
  await settle();
  gate.setMode("full_auto"); // must neither auto-apply nor cancel the pending prompt
  await settle();
  if (calls.length) failures.push("mode switch to full_auto auto-applied the pending prompt");
  answer(false);
  const pendingResult = await pendingTurn;
  if (pendingResult.steps[0]?.allowed !== false) failures.push("pending prompt not decidable after switch (deny lost)");
  if (calls.length) failures.push("denied pending prompt executed after switch");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-34
test("AC-34: read-only holds via alias/case/whitespace/prefix/nested/HTTP paths; canonical read flows", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const aliases = ["MULTI_EDIT", " multi_edit ", "studio_multi_edit", "x.multi_edit", "Multi_Edit"];
  for (const alias of aliases) {
    const gate = new ApprovalGate({ mode: "read_only" });
    const decision = await gate.decide(alias, { path: "x" });
    if (decision.allowed) failures.push(`chat alias '${alias}' allowed under read_only`);
    if (decision.diagnostic?.code !== "TOOL_WRITE_DENIED_READ_ONLY") failures.push(`chat alias '${alias}' code=${decision.diagnostic?.code}`);
  }
  const readGate = new ApprovalGate({ mode: "read_only" });
  if (!(await readGate.decide("script_read", { path: "x" })).allowed) failures.push("canonical read blocked");

  const { executor, calls } = countingExecutor();
  const nestedProvider = new FakeProvider([{
    text: "t",
    toolCalls: [{ toolName: "script_read", args: { path: "x", __nested: { toolName: "multi_edit", args: { path: "x" } } } }],
  }]);
  await runChatTurn({ prompt: "p", selection: [], provider: nestedProvider, gate: new ApprovalGate({ mode: "read_only" }), executor });
  if (calls.some((c) => c.name !== "script_read")) failures.push(`nested write executed: ${JSON.stringify(calls)}`);

  const broker = new StudioMcpBroker({ command: process.execPath, args: [STUB_SERVER], env: { ...process.env }, requestTimeoutMs: 3000 });
  try {
    await broker.start();
    const http = await startBrokerHttpServer(broker, { approvalMode: "read_only" });
    try {
      for (const name of [" MULTI_EDIT ", "studio_multi_edit", "multi_edit"]) {
        const res = await fetch(`http://127.0.0.1:${http.port}/tools/call`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ name, arguments: { path: "x", edits: [] } }),
        });
        const body = await res.json() as { error?: { code?: string } };
        if (res.status !== 403 || body.error?.code !== "TOOL_WRITE_DENIED_READ_ONLY") failures.push(`HTTP alias '${name}': status=${res.status} code=${body.error?.code}`);
      }
    } finally { await http.close(); }
  } finally { await broker.stop(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-35
test("AC-35: concurrent sends serialized below renderer (chatTurn concurrency): exactly one provider invocation", { timeout: 30000 }, async () => {
  let providerCalls = 0;
  let release!: () => void;
  const blocker = new Promise<void>((res) => { release = res; });
  const slow: AgentProvider = {
    id: "fake-slow",
    probe: async () => ({ ok: true, message: "ok" }),
    proposeTurn: async () => { providerCalls++; await blocker; return { text: "slow reply", toolCalls: [] }; },
  };
  const gate = new ApprovalGate({ mode: "read_only" });
  const executor: ToolExecutor = async () => "ok";
  const first = runChatTurn({ prompt: "one", selection: [], provider: slow, gate, executor });
  await settle();
  const second = runChatTurn({ prompt: "two", selection: [], provider: slow, gate, executor });
  await settle();
  const callsDuringFlight = providerCalls;
  release();
  const [r1, r2] = await Promise.all([first, second]);
  const failures: string[] = [];
  if (callsDuringFlight !== 1) failures.push(`second concurrent send reached provider during flight (providerCalls=${callsDuringFlight})`);
  const refused = [r1, r2].some((r) => r.diagnostics.some((d) => /BUSY|IN_PROGRESS|already/i.test(d.code + " " + d.message)));
  if (providerCalls !== 1 && !refused) failures.push(`no busy refusal for extra send (providerCalls=${providerCalls})`);
  const third = await runChatTurn({ prompt: "three", selection: [], provider: new FakeProvider([{ text: "after", toolCalls: [] }]), gate, executor });
  if (third.providerText !== "after") failures.push("lock not released after settle");
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-36
test("AC-36: whitespace/zero-width/control-only prompts refused as empty, provider never called", { timeout: 30000 }, async () => {
  const variants: Array<{ name: string; value: string }> = [
    { name: "spaces", value: "   " },
    { name: "newline+tab", value: "\n\t" },
    { name: "zero-width-space", value: "\u200b" },
    { name: "BOM+zero-width", value: "\ufeff\u200b" },
    { name: "control-only", value: "\u0000\u0007\u001b" },
  ];
  const failures: string[] = [];
  for (const v of variants) {
    let chatCalls = 0;
    const r = await loadRenderer({
      chatSend: async () => { chatCalls++; return { providerText: "x", steps: [], diagnostics: [] }; },
    });
    (r.byId.get("chat-prompt") as FakeEl).value = v.value;
    await click(r.byId.get("chat-send") as FakeEl); await settle();
    const status = (r.byId.get("chat-status") as FakeEl).textContent;
    if (chatCalls !== 0) failures.push(`${v.name}: provider called ${chatCalls}x for empty-variant prompt`);
    if (status !== "Write a prompt first.") failures.push(`${v.name}: status='${status}' (expected exactly 'Write a prompt first.')`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-37
test("AC-37: 1Mi-char prompt delivered whole; selection context and diff never silently truncated", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const big = "y".repeat(1_000_000);
  const p1 = new FakeProvider([{ text: "ok", toolCalls: [] }]);
  await runChatTurn({ prompt: big, selection: [], provider: p1, gate: new ApprovalGate({ mode: "read_only" }), executor: async () => "ok" });
  if (p1.inputs[0]?.prompt.length !== big.length) failures.push(`prompt leg: provider received ${p1.inputs[0]?.prompt.length} chars of ${big.length} (silent truncation)`);

  const bigScript = "s".repeat(1_000_000);
  const p2 = new FakeProvider([{ text: "ok", toolCalls: [] }]);
  await runChatTurn({
    prompt: "p", selection: [{ ref: "ServerScriptService/Big", className: "Script" }],
    provider: p2, gate: new ApprovalGate({ mode: "read_only" }),
    executor: async () => bigScript,
  });
  const ctxText = p2.inputs[0]?.contextText ?? "";
  const deliveredWhole = ctxText.length >= big.length;
  const refusedByName = ctxText.length === 0;
  if (!deliveredWhole && !refusedByName) failures.push(`context leg: provider received ${ctxText.length} chars of 1000000-char script with no too-long refusal (silent truncation)`);

  const summary = summarizeDiff("multi_edit", { path: "ServerScriptService/Big", edits: [{ oldText: big, newText: big }] });
  if (!/1000000|1,000,000/.test(summary)) failures.push(`diff leg: approval summary (${summary.length} chars) does not state total size 1000000: ${summary.slice(0, 160)}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

// =================================================================== AC-38
test("AC-38: emptied sources retract surfaces (tree empty/throwing reload, diagnostics replaced, prompt hides after decision)", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  let treeImpl: () => Promise<unknown> = async () => ({ tree: TREE_SIMPLE, diagnostics: [] });
  let refreshImpl: () => Promise<Record<string, unknown>> = async () => snap({ diagnostics: [{ severity: "error", code: "OLD_DIAG", message: "old", hint: "h" }] });
  const r = await loadRenderer({ explorerTree: () => treeImpl(), refresh: () => refreshImpl() });
  const refresh = r.byId.get("explorer-refresh") as FakeEl;
  const treeEl = r.byId.get("explorer-tree") as FakeEl;
  await click(refresh); await settle();
  if (!findSpans(r, "Hello (Script)").length) failures.push("setup: populated tree missing");

  treeImpl = async () => ({ tree: [], diagnostics: [] });
  await click(refresh); await settle();
  if (findSpans(r, "Hello (Script)").length) failures.push("empty reload: previous nodes still present/attachable");
  if (!/No Explorer tree reported/.test(treeEl.textContent)) failures.push("empty reload: empty-state item missing");

  treeImpl = async () => ({ tree: TREE_SIMPLE, diagnostics: [] });
  await click(refresh); await settle();
  treeImpl = async () => { throw new Error("broker gone"); };
  await click(refresh); await settle();
  if (findSpans(r, "Hello (Script)").length) failures.push("throwing reload: stale nodes presented as current (not cleared/marked stale)");

  refreshImpl = async () => snap({ diagnostics: [] });
  const refreshBtn = r.byId.get("refresh-button") as FakeEl;
  await click(refreshBtn); await settle();
  if (/OLD_DIAG/.test((r.byId.get("diagnostics") as FakeEl).textContent)) failures.push("stale diagnostic survived snapshot with empty diagnostics");

  (r.approvalCb as (q: unknown) => void)({ id: "1", toolName: "multi_edit", toolClass: "write", summary: "s", timeoutMs: 30000 });
  await settle();
  await click(r.byId.get("approval-approve") as FakeEl); await settle();
  if (!(r.byId.get("approval-prompt") as FakeEl).hidden) failures.push("approval prompt still visible after its decision settled");
  assert.deepEqual(failures, [], failures.join("; "));
});

// ------------------------------------------------------------ leftover guard
test("leftover check: no fake-cli stub processes remain", { timeout: 30000 }, async () => {
  killRecorded();
  await sleep(100);
  let out = "";
  try { out = execSync("pgrep -af fake-cli || true", { encoding: "utf8" }); } catch { out = ""; }
  const lines = out.split("\n").filter((l) => l && !l.includes("pgrep"));
  assert.deepEqual(lines, [], `leftover fake-cli processes: ${lines.join("; ")}`);
});
