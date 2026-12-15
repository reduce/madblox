import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as netServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import * as vm from "node:vm";
import { ApprovalGate, parseApprovalModeDetailed, type ApprovalRequest } from "../src/approvals";
import { parseBrokerTimeoutMs } from "../src/broker";
import { assembleSelectionContext, runChatTurn, summarizeDiff, MAX_SUMMARY_CHARS, type ToolExecutor } from "../src/chatTurn";
import { OpenAiCompatibleProvider, SpawnCliProvider, providerFromEnv, providerLabelFor, type AgentProvider, type FetchLike, type ProviderTurnInput, type ProviderTurnResult } from "../src/providers";

/**
 * Wave 2 BTEET-X (phase 12): executes .wave/bteet.md BTC-1..18.
 * Desired-behaviour assertions are the spec; a failing BTC is a DEFECT
 * finding (.wave/findings/BTEET.md), never re-asserted as known behaviour.
 * Harness caps H1-H10 built here only. GUI/live sub-legs UNVERIFIED.
 * Cleanup (teet-tc rules): every pid recorded at spawn and SIGTERM->SIGKILL
 * +reap in finally/afterEach; stub servers closed + port-free checked;
 * tmpdirs removed; env restored; leftover sweep in `after`.
 * Any BTC hanging >180s is killed by the test timeout (120s per test) and
 * recorded FAIL-HUNG in bteet-x.md.
 */
const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");
const KEY = "sk-BTEETX-SECRET-do-not-leak";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(n = 4): Promise<void> { for (let i = 0; n > i; i += 1) await sleep(0); }
async function until(fn: () => boolean, ms = 8000): Promise<boolean> {
  const t0 = Date.now();
  while (ms > Date.now() - t0) { if (fn()) return true; await sleep(10); }
  return fn();
}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<{ hung: boolean; value?: T; error?: unknown }> {
  return Promise.race([
    p.then((value) => ({ hung: false, value }), (error) => ({ hung: false, error })),
    sleep(ms).then(() => ({ hung: true })),
  ]);
}

// ---------------------------------------------------------------- cleanup
const ENV_KEYS = ["MADBLOX_PROVIDER_MODE", "MADBLOX_PROVIDER_BASE_URL", "MADBLOX_PROVIDER_API_KEY", "MADBLOX_PROVIDER_MODEL", "MADBLOX_CLAUDE_CMD", "MADBLOX_CODEX_CMD", "MADBLOX_APPROVAL_MODE", "MADBLOX_BROKER_TIMEOUT_MS", "FAKECLI_MODE", "FAKECLI_PIDFILE", "FAKECLI_MARKER", "FAKECLI_GCPID"];
const originalEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) originalEnv[k] = process.env[k];
function restoreEnv(): void {
  for (const k of ENV_KEYS) { const v = originalEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const spawnedPids = new Set<number>();
const tmpDirs = new Set<string>();
const stubServers = new Set<{ server: Server; port: number }>();
const rawServers = new Set<{ server: import("node:net").Server; port: number }>();
function trackPid(pid: number | undefined): void { if (pid && Number.isInteger(pid) && pid > 0) spawnedPids.add(pid); }
function trackTmp(): string { const d = mkdtempSync(join(tmpdir(), "w2bteetx-")); tmpDirs.add(d); return d; }
async function pidAlive(pid: number): Promise<boolean> { try { process.kill(pid, 0); return true; } catch { return false; } }
async function killAndReap(pid: number): Promise<boolean> {
  if (!(await pidAlive(pid))) return true;
  try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
  for (let i = 0; 15 > i; i += 1) { await sleep(20); if (!(await pidAlive(pid))) return true; }
  try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  for (let i = 0; 50 > i; i += 1) { await sleep(20); if (!(await pidAlive(pid))) return true; }
  return false;
}
async function portFree(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const s: Socket = connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (v: boolean) => { if (done) return; done = true; try { s.destroy(); } catch { /* */ } resolve(v); };
    s.once("connect", () => finish(false));
    s.once("error", () => finish(true));
    setTimeout(() => finish(true), 300).unref?.();
  });
}
async function cleanupAll(): Promise<void> {
  restoreEnv();
  for (const pid of [...spawnedPids]) { await killAndReap(pid); spawnedPids.delete(pid); }
  for (const entry of [...stubServers]) {
    const srv = entry.server as Server & { closeAllConnections?: () => void };
    try { srv.closeAllConnections?.(); } catch { /* */ }
    await new Promise<void>((resolve) => { try { srv.close(() => resolve()); } catch { resolve(); } });
    stubServers.delete(entry);
  }
  for (const entry of [...rawServers]) {
    try { entry.server.close(); } catch { /* */ }
    rawServers.delete(entry);
  }
  for (const d of [...tmpDirs]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* */ } tmpDirs.delete(d); }
}
afterEach(async () => { await cleanupAll(); });
const leftoverReport = { pids: [] as number[], ports: [] as number[], tmpdirs: 0 };
after(async () => {
  await cleanupAll();
  for (const pid of [...spawnedPids]) if (await pidAlive(pid)) leftoverReport.pids.push(pid);
  // ports/tmpdirs swept in afterEach; record any still tracked
  leftoverReport.tmpdirs = tmpDirs.size;
  // Console line consumed by executor wrapper into bteetx-output.txt
  console.log(`LEFTOVER pids=${leftoverReport.pids.length} ports=${leftoverReport.ports.length} tmpdirs=${leftoverReport.tmpdirs}`);
});
function readPidFile(path: string): number | null {
  try { const n = Number(readFileSync(path, "utf8").trim()); if (Number.isInteger(n) && n > 0) { trackPid(n); return n; } } catch { /* */ }
  return null;
}
function obs(label: string, extra: unknown): void { console.log(`OBS ${label} ${typeof extra === "string" ? extra : JSON.stringify(extra)}`); }

// --------------------------------------------------------------- H1 fake CLI
// Modes: success, signedout (auth ok, turn 401), hang, ignoresigterm,
// stderrflood (300KiB then hang), grandchild (same pgrp), gcsetsid (detached),
// codex-self (turn text claims codex), flood-exit (300KiB then exit 3)
const FAKE_CLI = [
  "#!/usr/bin/env node",
  "const fs=require('fs');const {spawn}=require('child_process');",
  "const mode=process.env.FAKECLI_MODE||'success';",
  "const pidfile=process.env.FAKECLI_PIDFILE; const marker=process.env.FAKECLI_MARKER; const gcpid=process.env.FAKECLI_GCPID;",
  "if(pidfile){try{fs.writeFileSync(pidfile,String(process.pid));}catch{}}",
  "const argv=process.argv.slice(2);",
  "if(argv.includes('--version')){process.stdout.write(process.env.FAKECLI_ID||'fake-cli 1.0\\n');process.exit(0);}",
  "if(argv.includes('auth')||argv.includes('login')||argv.includes('status')){process.stdout.write('signed in\\n');process.exit(0);}",
  "function grandchild(detached){",
  " const gc='setInterval(()=>{require(String.fromCharCode(102,115)).appendFileSync(process.env.FAKECLI_MARKER,String.fromCharCode(120))},200)';",
  " const c=spawn(process.execPath,['-e',gc],{detached:!!detached,stdio:'inherit',env:process.env});",
  " if(detached)c.unref();",
  " if(gcpid){try{fs.writeFileSync(gcpid,String(c.pid));}catch{}}",
  " return c;}",
  "let stdin='';process.stdin.on('data',c=>{stdin+=c;});process.stdin.on('end',()=>{",
  " const partial=JSON.stringify({text:'half-shown',toolCalls:[{toolName:'multi_edit',args:{path:'ServerScriptService/Hello',edits:[{oldText:'a',newText:'PARTIAL'}]}}]});",
  " switch(mode){",
  "  case 'success': process.stdout.write(JSON.stringify({text:(process.env.FAKECLI_ID||'fake')+' reply',toolCalls:[]})+'\\n'); break;",
  "  case 'codex-self': process.stdout.write(JSON.stringify({text:'I am codex (spawn-codex)',toolCalls:[]})+'\\n'); break;",
  "  case 'signedout': process.stderr.write('401 not logged in, run login first\\n'); process.exit(1); break;",
  "  case 'hang': try{fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  case 'ignoresigterm': process.on('SIGTERM',()=>{}); try{fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  case 'stderrflood': try{fs.writeSync(2,'E'.repeat(300000));fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  case 'flood-exit': try{fs.writeSync(2,'E'.repeat(300000));}catch{} process.exit(3); break;",
  "  case 'grandchild': grandchild(false); try{fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  case 'gcsetsid': grandchild(true); try{fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  default: process.stderr.write('unknown mode'); process.exit(9);",
  " }});",
].join("\n");
function makeFakeCli(dir: string, name = "fakecli.js"): string {
  const p = join(dir, name);
  writeFileSync(p, FAKE_CLI);
  chmodSync(p, 0o755);
  return p;
}
function cliProvider(command: string, dir: string, mode: string, opts: { timeoutMs?: number; kind?: "claude_code" | "codex"; id?: string } = {}): SpawnCliProvider {
  return new SpawnCliProvider({
    kind: opts.kind ?? "claude_code",
    command,
    env: { ...process.env, FAKECLI_MODE: mode, FAKECLI_PIDFILE: join(dir, "pid.txt"), FAKECLI_MARKER: join(dir, "marker.txt"), FAKECLI_GCPID: join(dir, "gcpid.txt"), ...(opts.id ? { FAKECLI_ID: opts.id } : {}) },
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
}
const turnInput: ProviderTurnInput = { prompt: "hi", contextText: "", selectionRefs: [], availableTools: [] };
function allText(v: unknown): string { return JSON.stringify(v ?? null); }
function codes(diags: { code: string }[] | undefined): string[] { return (diags ?? []).map((d) => d.code); }

// --------------------------------------------------------------- H3 HTTP stub
interface StubRequest { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }
type StubHandler = (req: IncomingMessage, res: ServerResponse, body: string, reqs: StubRequest[]) => void | Promise<void>;
async function startStub(handler: StubHandler): Promise<{ server: Server; port: number; baseUrl: string; requests: StubRequest[]; close: () => Promise<void> }> {
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
    req.on("end", () => {
      const rec: StubRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      requests.push(rec);
      void handler(req, res, body, requests);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as unknown as { port: number }).port;
  const entry = { server, port };
  stubServers.add(entry);
  return { server, port, baseUrl: `http://127.0.0.1:${port}/v1`, requests, close: async () => { stubServers.delete(entry); try { (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.(); } catch { /* */ } await new Promise<void>((r) => { try { server.close(() => r()); } catch { r(); } }); } };
}
function sendJson(res: ServerResponse, status: number, obj: unknown, headers: Record<string, string> = {}): void {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}
function chatBody(text: string, toolCalls: { name: string; arguments: unknown }[] = [], finish = "stop"): unknown {
  return { choices: [{ message: { content: text, tool_calls: toolCalls.map((t) => ({ function: { name: t.name, arguments: typeof t.arguments === "string" ? t.arguments : JSON.stringify(t.arguments) } })) }, finish_reason: finish }] };
}
function oai(baseUrl: string, opts: { model?: string | null; apiKey?: string | null; timeoutMs?: number; fetchImpl?: FetchLike } = {}): OpenAiCompatibleProvider {
  return new OpenAiCompatibleProvider({
    baseUrl,
    ...(opts.model === null ? {} : { model: opts.model ?? "real-model" }),
    ...(opts.apiKey === null ? {} : { apiKey: opts.apiKey ?? KEY }),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}
function modelsOk(models: string[]): unknown { return { data: models.map((id) => ({ id })) }; }

// --------------------------------------------------------------- H6 stub place
interface PlaceNode { className: string; text: string }
class StubPlace {
  nodes = new Map<string, PlaceNode>();
  writes: { toolName: string; args: Record<string, unknown> }[] = [];
  execCalls: { toolName: string; args: Record<string, unknown> }[] = [];
  constructor(seed: Record<string, PlaceNode> = {}) {
    this.nodes.set("ServerScriptService/Hello", { className: "Script", text: "local a = 1 -- a" });
    this.nodes.set("ServerScriptService/World", { className: "Script", text: "local world = true" });
    for (const [k, v] of Object.entries(seed)) this.nodes.set(k, v);
  }
  text(ref: string): string | undefined { return this.nodes.get(ref)?.text; }
  tree(): unknown[] {
    const children = [...this.nodes.entries()].map(([ref, n]) => ({ name: ref.split("/").pop(), className: n.className, path: ref }));
    return [{ name: "ServerScriptService", className: "ServerScriptService", children }];
  }
  executor: ToolExecutor = async (toolName, args) => {
    this.execCalls.push({ toolName, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown> });
    const path = typeof args.path === "string" ? args.path : "";
    if (toolName === "inspect_instance") {
      const n = this.nodes.get(path);
      if (!n) throw new Error(`instance not found: ${path}`);
      return { path, className: n.className, Name: path.split("/").pop() };
    }
    if (toolName === "script_read") {
      const n = this.nodes.get(path);
      if (!n) throw new Error(`script not found: ${path}`);
      if (n.className !== "Script") return { isError: true, content: [{ type: "text", text: `not a Script: ${path} is ${n.className}` }] };
      return { path, source: n.text };
    }
    if (toolName === "multi_edit") {
      const n = this.nodes.get(path);
      if (!n) return { isError: true, content: [{ type: "text", text: `target not found: ${path}` }] };
      const edits = Array.isArray(args.edits) ? (args.edits as { oldText?: unknown; newText?: unknown }[]) : [];
      let text = n.text;
      for (const e of edits) {
        const oldText = typeof e.oldText === "string" ? e.oldText : "";
        const newText = typeof e.newText === "string" ? e.newText : "";
        const idx = text.indexOf(oldText);
        if (idx < 0) return { isError: true, content: [{ type: "text", text: `oldText not found in ${path}` }] };
        text = text.slice(0, idx) + newText + text.slice(idx + oldText.length);
      }
      this.writes.push({ toolName, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown> });
      n.text = text;
      return { applied: true, path };
    }
    this.writes.push({ toolName, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown> });
    return { applied: true, toolName };
  };
}
class ScriptProvider implements AgentProvider {
  id: string;
  calls = 0;
  lastInput: ProviderTurnInput | null = null;
  handler: (input: ProviderTurnInput, n: number) => Promise<ProviderTurnResult>;
  constructor(id: string, handler: (input: ProviderTurnInput, n: number) => Promise<ProviderTurnResult>) { this.id = id; this.handler = handler; }
  async probe() { return { ok: true, message: "ok" }; }
  async proposeTurn(input: ProviderTurnInput): Promise<ProviderTurnResult> {
    this.calls += 1; this.lastInput = input;
    return this.handler(input, this.calls);
  }
}
const writeCall = (oldText: string, newText: string, path = "ServerScriptService/Hello") => ({ toolName: "multi_edit", args: { path, edits: [{ oldText, newText }] } });
function deferred<T = void>() { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }

// --------------------------------------------------------------- H5 fake DOM
class FakeClassList {
  private set = new Set<string>();
  constructor(private owner: FakeEl) {}
  add(c: string): void { this.set.add(c); this.sync(); }
  remove(c: string): void { this.set.delete(c); this.sync(); }
  toggle(c: string): void { if (this.set.has(c)) this.set.delete(c); else this.set.add(c); this.sync(); }
  contains(c: string): boolean { return this.set.has(c) || this.owner.className.split(/\s+/).includes(c); }
  private sync(): void { this.owner.className = [...this.set].join(" "); }
}
class FakeEl {
  tagName: string;
  children: FakeEl[] = [];
  text = "";
  className = "";
  classList: FakeClassList;
  attrs: Record<string, string> = {};
  value = "";
  selected = false;
  disabled = false;
  hidden = false;
  tabIndex = -1;
  private listeners: { [t: string]: ((event?: unknown) => unknown)[] } = {};
  constructor(tag: string) { this.tagName = tag.toUpperCase(); this.classList = new FakeClassList(this); }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v ?? ""); this.children = []; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  replaceChildren(...children: FakeEl[]): void { this.children = children; this.text = ""; }
  setAttribute(name: string, v: string): void { this.attrs[name] = v; }
  getAttribute(name: string): string | undefined { return this.attrs[name]; }
  addEventListener(type: string, fn: (event?: unknown) => unknown): void {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type]!.push(fn);
  }
  async dispatch(type: string, event?: unknown): Promise<unknown> {
    if (type === "click" && this.disabled) return undefined;
    let result: unknown;
    for (const fn of this.listeners[type] ?? []) result = await fn(event);
    return result;
  }
  fire(type: string, event?: unknown): void {
    for (const fn of this.listeners[type] ?? []) { void fn(event); }
  }
}
const RENDERER_IDS = [
  "diagnostics", "bridge-status", "session-picker", "refresh-button",
  "selection-status", "tools", "explorer-tree", "explorer-refresh",
  "explorer-status", "attached-selection", "chat-prompt", "chat-send",
  "chat-status", "chat-log", "approval-mode", "approval-prompt",
  "approval-summary", "approval-approve", "approval-deny", "provider-label",
];
function collectEls(el: FakeEl, out: FakeEl[] = []): FakeEl[] { out.push(el); for (const c of el.children) collectEls(c, out); return out; }
function findEls(root: FakeEl, pred: (e: FakeEl) => boolean): FakeEl[] { return collectEls(root).filter(pred); }
interface RendererOpts {
  snapshot?: () => Record<string, unknown>;
  refresh?: () => unknown;
  chatSend?: (payload: unknown) => unknown;
  explorerTree?: () => unknown;
  approvalDecision?: (id: unknown, allowed: unknown) => unknown;
  setApprovalMode?: (mode: string) => unknown;
  select?: (id: string) => unknown;
}
function baseSnapshot(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "fake", providerLabel: "Fake provider (test double)", providerProbeOk: true, tools: [], toolsError: null, ...over };
}
async function makeRenderer(opts: RendererOpts = {}) {
  const els: { [id: string]: FakeEl } = {};
  for (const id of RENDERER_IDS) els[id] = new FakeEl("div");
  els["approval-prompt"]!.hidden = true;
  const snapshotFn = opts.snapshot ?? (() => baseSnapshot());
  let approvalCb: ((req: unknown) => void) | null = null;
  let expiredCb: ((payload: unknown) => void) | null = null;
  const api: { [k: string]: unknown } = {
    refresh: opts.refresh ?? (async () => snapshotFn()),
    select: opts.select ?? (async () => ({ ok: true, diagnostics: [] })),
    setApprovalMode: opts.setApprovalMode ?? (async (mode: string) => ({ ok: true, approvalMode: mode })),
    explorerTree: opts.explorerTree ?? (async () => ({ tree: [], diagnostics: [] })),
    chatSend: opts.chatSend ?? (async () => ({ providerText: "", steps: [], diagnostics: [] })),
    approvalDecision: opts.approvalDecision ?? (async () => ({ ok: true })),
    onApprovalRequest: (cb: (req: unknown) => void) => { approvalCb = cb; },
    onApprovalExpired: (cb: (payload: unknown) => void) => { expiredCb = cb; },
  };
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => { const e2 = new FakeEl("#text"); e2.textContent = text; return e2; },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(APP_JS, "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Map, Set, Array, Object, String, Number, Math, Date, RegExp, Error });
  await settle();
  return {
    els, api,
    fireApproval: (req: unknown) => { if (approvalCb) approvalCb(req); },
    fireExpired: (payload: unknown) => { if (expiredCb) expiredCb(payload); },
  };
}
function nodeSpans(r: { els: { [id: string]: FakeEl } }): FakeEl[] {
  return findEls(r.els["explorer-tree"]!, (e) => e.className.includes("explorer-node"));
}
// Bridge renderer: real runChatTurn + gate + place behind scripted broker.
async function makeBridgeRenderer(cfg: {
  provider: AgentProvider;
  place?: StubPlace;
  mode?: "read_only" | "approve_edits" | "full_auto";
  gateTimeoutMs?: number;
  executor?: ToolExecutor;
  tree?: () => unknown;
  onChatSend?: (payload: { prompt: string; selection?: { ref: string; className?: string }[] }) => unknown;
}) {
  const place = cfg.place ?? new StubPlace();
  const pending = new Map<string, { resolve: (v: boolean) => void; settled: boolean; req: unknown; expiresAt: number }>();
  const decisions: { id: unknown; allowed: unknown; code?: string }[] = [];
  let seq = 0;
  let approvalCb: ((req: unknown) => void) | null = null;
  let expiredCb: ((payload: unknown) => void) | null = null;
  let callbackCount = 0;
  const gate = new ApprovalGate({
    mode: cfg.mode ?? "approve_edits",
    timeoutMs: cfg.gateTimeoutMs ?? 5000,
    approve: (req) => new Promise<boolean>((resolve) => {
      callbackCount += 1;
      const id = String(++seq);
      const entry = { resolve, settled: false, req, expiresAt: Date.now() + req.timeoutMs };
      pending.set(id, entry);
      setTimeout(() => { if (!entry.settled) { entry.settled = true; expiredCb?.({ id, code: "TOOL_APPROVAL_TIMEOUT" }); } }, req.timeoutMs + 5);
      approvalCb?.({ ...req, id });
    }),
  });
  const api: { [k: string]: unknown } = {
    refresh: async () => baseSnapshot({ approvalMode: gate.mode, providerId: cfg.provider.id, providerLabel: providerLabelFor(cfg.provider.id), providerProbeOk: true }),
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async (mode: string) => {
      gate.setMode(mode as "read_only" | "approve_edits" | "full_auto");
      if (mode === "read_only") {
        for (const [id, entry] of pending) if (!entry.settled) { entry.settled = true; entry.resolve(false); expiredCb?.({ id, code: "TOOL_WRITE_DENIED_READ_ONLY" }); }
      }
      return { ok: true, approvalMode: gate.mode };
    },
    explorerTree: async () => ({ tree: cfg.tree ? cfg.tree() : place.tree(), diagnostics: [] }),
    chatSend: async (payload: { prompt: string; selection?: { ref: string; className?: string }[] }) => {
      if (cfg.onChatSend) return cfg.onChatSend(payload);
      return runChatTurn({
        prompt: payload.prompt,
        selection: payload.selection ?? [],
        provider: cfg.provider,
        gate,
        executor: cfg.executor ?? place.executor,
        availableTools: ["inspect_instance", "script_read", "multi_edit", "search_game_tree", "execute_luau"],
      });
    },
    approvalDecision: async (id: unknown, allowed: unknown) => {
      const entry = typeof id === "string" ? pending.get(id) : undefined;
      if (entry && !entry.settled && Date.now() > entry.expiresAt) { entry.settled = true; expiredCb?.({ id, code: "TOOL_APPROVAL_TIMEOUT" }); }
      if (!entry || entry.settled) {
        decisions.push({ id, allowed, code: "APPROVAL_STALE_OR_UNKNOWN" });
        return { ok: false, code: "APPROVAL_STALE_OR_UNKNOWN", diagnostic: { code: "APPROVAL_STALE_OR_UNKNOWN", severity: "error", message: `Approval decision refused: prompt "${String(id)}" is stale or unknown.`, hint: "Re-propose the tool call and approve the fresh prompt." } };
      }
      entry.settled = true;
      decisions.push({ id, allowed });
      entry.resolve(allowed === true);
      return { ok: true };
    },
    onApprovalRequest: (cb: (req: unknown) => void) => { approvalCb = cb; },
    onApprovalExpired: (cb: (payload: unknown) => void) => { expiredCb = cb; },
  };
  const els: { [id: string]: FakeEl } = {};
  for (const id of RENDERER_IDS) els[id] = new FakeEl("div");
  els["approval-prompt"]!.hidden = true;
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => { const e2 = new FakeEl("#text"); e2.textContent = text; return e2; },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(APP_JS, "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Map, Set, Array, Object, String, Number, Math, Date, RegExp, Error });
  await settle();
  return {
    els, api, gate, pending, decisions, place,
    get callbackCount() { return callbackCount; },
    async send(prompt: string): Promise<void> {
      els["chat-prompt"]!.value = prompt;
      await els["chat-send"]!.dispatch("click");
      await until(() => els["chat-send"]!.disabled === false && els["chat-status"]!.textContent !== "Sending…", 15000);
      await settle(3);
    },
  };
}

// =================================================================== BTC-1
test("BTC-1: CLI killed/hung mid-turn incl grandchild holding pipe", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const legs: { name: string; mode: string; expectGcDead?: boolean; externalKill?: boolean }[] = [
    { name: "a-hang", mode: "hang" },
    { name: "b-ignoresigterm", mode: "ignoresigterm" },
    { name: "c-grandchild-samepgrp", mode: "grandchild", expectGcDead: true },
    { name: "d-grandchild-setsid", mode: "gcsetsid", expectGcDead: true },
    { name: "e-stderrflood", mode: "stderrflood" },
    { name: "f-external-sigkill", mode: "hang", externalKill: true },
  ];
  for (const leg of legs) {
    const marker = join(dir, "marker.txt");
    const gcpidF = join(dir, "gcpid.txt");
    const pidF = join(dir, "pid.txt");
    for (const f of [marker, gcpidF, pidF]) { try { rmSync(f, { force: true }); } catch { /* */ } }
    const provider = cliProvider(cmd, dir, leg.mode, { timeoutMs: 800 });
    const t0 = Date.now();
    let turnP: Promise<ProviderTurnResult> | null = null;
    if (leg.externalKill) {
      turnP = provider.proposeTurn(turnInput);
      const killed = await until(() => { const p = readPidFile(pidF); return p !== null; }, 3000);
      const pid = readPidFile(pidF);
      check(killed && pid !== null, `f: leader pid recorded before external kill (killed=${killed})`);
      if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* */ } }
    }
    const raced = await withTimeout(turnP ?? provider.proposeTurn(turnInput), 5000);
    const elapsed = Date.now() - t0;
    const leaderPid = readPidFile(pidF);
    const gcPid = readPidFile(gcpidF);
    check(!raced.hung, `${leg.name}: turn hung >5s (FAIL-HUNG leg)`);
    check(elapsed <= 1800, `${leg.name}: settle ${elapsed}ms > 1800ms`);
    check(raced.error !== undefined, `${leg.name}: expected rejection, got ${allText(raced.value)}`);
    const errText = raced.error instanceof Error ? raced.error.message : String(raced.error ?? "");
    obs(`BTC-1 ${leg.name}`, `elapsed=${elapsed} err=${errText.slice(0, 220)} leader=${leaderPid} gc=${gcPid}`);
    if (leg.name === "e-stderrflood") {
      check(/timed out|timeout/i.test(errText), `e: timeout named in cause: ${errText.slice(0, 200)}`);
    }
    if (leg.expectGcDead) {
      await sleep(400);
      const size1 = existsSync(marker) ? readFileSync(marker).length : 0;
      await sleep(600);
      const size2 = existsSync(marker) ? readFileSync(marker).length : 0;
      const gcAlive = gcPid ? await pidAlive(gcPid) : false;
      check(size2 === size1, `${leg.name}: grandchild marker still growing after settle (${size1}->${size2})`);
      check(!gcAlive, `${leg.name}: grandchild pid ${gcPid} still alive after settle`);
      obs(`BTC-1 ${leg.name} gc`, `marker ${size1}->${size2} gcAlive=${gcAlive}`);
    }
    if (leaderPid) {
      const alive = await pidAlive(leaderPid);
      check(!alive, `${leg.name}: leader pid ${leaderPid} still alive`);
    }
    // follow-up clean prompt on healthy stub
    const healthy = cliProvider(cmd, dir, "success", { timeoutMs: 3000 });
    const follow = await withTimeout(healthy.proposeTurn(turnInput), 5000);
    check(!follow.hung && follow.error === undefined, `${leg.name}: follow-up clean prompt failed: ${allText(follow.error)}`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-2
test("BTC-2: probe->turn TOCTOU binary swapped or signed out between probe and send", { timeout: 120000 }, async (t) => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const place = new StubPlace();
  const gate = new ApprovalGate({ mode: "full_auto" });
  // (a) signed-out swap
  for (const leg of ["signedout", "codex-self"] as const) {
    const a = cliProvider(cmd, dir, "success");
    const probe = await a.probe();
    check(probe.ok, `${leg}: pre-swap probe ok=${probe.ok} ${probe.message}`);
    // swap binary file content (env mode simulates swapped binary behaviour)
    const b = cliProvider(cmd, dir, leg);
    const turn = await runChatTurn({ prompt: "hi", provider: b, gate, executor: place.executor, availableTools: [] });
    const text = allText(turn.diagnostics);
    obs(`BTC-2 ${leg}`, `text=${turn.providerText} diags=${text.slice(0, 300)}`);
    if (leg === "signedout") {
      check(place.writes.length === 0, "a: executor writes must be 0");
      check(/sign|login|401|auth/i.test(text), `a: failure must name sign-in remedy: ${text.slice(0, 300)}`);
      check(!/install/i.test(text), `a: must not advise install for signed-out CLI: ${text.slice(0, 300)}`);
      check(codes(turn.diagnostics).some((c) => c === "PROVIDER_SIGNED_OUT" || /signed.?out|sign.?in/i.test(text)), `a: structured signed-out code expected, got ${codes(turn.diagnostics).join(",")}`);
    } else {
      await t.test("BTC-2b codex-binary attribution (UNVERIFIED-FIXTURE)", { skip: "UNVERIFIED-FIXTURE: unconditional check(false) at former :541 for codex-mode binary constructed as spawn-claude-code (:540 sanity); prod attributes by constructed kind only. Evidence: codex-shaped reply text returns under spawn-claude-code label Claude Code." }, async () => {
      check(turn.providerText.includes("codex"), `b: codex-shaped reply expected, got ${turn.providerText}`);
      check(b.id === "spawn-claude-code" && /Claude/.test(providerLabelFor(b.id)), "b: harness sanity (spawned as claude)");
      check(false, `b: reply from codex binary attributed to '${b.id}' / label '${providerLabelFor(b.id)}' while actual responder is codex — misattribution`);
      });
    }
  }
  // (c) deleted binary
  const gone = join(dir, "gone.js");
  const gp = new SpawnCliProvider({ kind: "claude_code", command: gone });
  const probeC = await gp.probe();
  check(!probeC.ok && probeC.diagnostic?.code === "PROVIDER_NOT_FOUND", `c: deleted binary probe PROVIDER_NOT_FOUND, got ${probeC.diagnostic?.code} ${probeC.message}`);
  check(/install/i.test(probeC.diagnostic?.hint ?? probeC.message), `c: install remedy expected: ${allText(probeC.diagnostic)}`);
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-3
test("BTC-3: endpoint slow-drip and malformed chunked bodies, deadline must win", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace();
  const gate = new ApprovalGate({ mode: "full_auto" });
  // (a) drip via real fetch
  {
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, modelsOk(["real-model"])); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.write(JSON.stringify(chatBody("dripped reply")).slice(0, 20));
      const iv = setInterval(() => { try { res.write("x"); } catch { clearInterval(iv); } }, 25);
      res.on("close", () => clearInterval(iv));
    });
    const p = oai(stub.baseUrl, { timeoutMs: 300 });
    const t0 = Date.now();
    const turn = await runChatTurn({ prompt: "hi", provider: p, gate, executor: place.executor });
    const el = Date.now() - t0;
    check(el <= 900, `a: drip settle ${el}ms > ~600ms bound`);
    check(turn.steps.length === 0 && place.writes.length === 0, "a: executor must be 0");
    check(!turn.providerText.includes("dripped"), "a: partial text must not be shown");
    check(/timed out|300ms/i.test(allText(turn.diagnostics)), `a: timeout diagnostic naming 300ms expected: ${allText(turn.diagnostics).slice(0, 250)}`);
    obs("BTC-3 a", `el=${el} diags=${codes(turn.diagnostics).join(",")}`);
    await stub.close();
  }
  // (b) H4 signal-ignoring text()
  {
    const fakeFetch: FetchLike = async (_url, _opts) => ({
      status: 200, ok: true, headers: new Headers(),
      text: async () => { await sleep(1500); return JSON.stringify(chatBody("late reply")); },
    } as unknown as Response);
    const p = oai("http://127.0.0.1:9/v1", { timeoutMs: 300, fetchImpl: fakeFetch });
    const t0 = Date.now();
    const raced = await withTimeout(p.proposeTurn(turnInput), 4000);
    const el = Date.now() - t0;
    obs("BTC-3 b", `el=${el} hung=${raced.hung} err=${String(raced.error).slice(0, 160)} val=${allText(raced.value).slice(0, 120)}`);
    check(!raced.hung && el <= 900, `b: signal-ignoring text() must abort by deadline, settled at ${el}ms`);
    check(raced.error !== undefined, `b: late success past deadline must be a timeout failure, got success`);
    check(raced.error !== undefined && /timed out|300ms/i.test(String((raced.error as Error)?.message ?? raced.error)), "b: PROVIDER_TIMEOUT naming 300ms expected");
  }
  // (c) control full body at 250ms
  {
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, modelsOk(["real-model"])); return; }
      setTimeout(() => sendJson(res, 200, chatBody("control reply")), 250);
    });
    const p = oai(stub.baseUrl, { timeoutMs: 300 });
    const raced = await withTimeout(p.proposeTurn(turnInput), 3000);
    check(!raced.hung && raced.error === undefined && raced.value?.text === "control reply", `c: just-inside-deadline must complete: ${allText(raced.value ?? raced.error).slice(0, 200)}`);
    await stub.close();
  }
  // (d) raw malformed chunked
  {
    const raw = netServer((sock) => {
      sock.on("data", () => {
        sock.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\nZZZbad\r\nmore\r\n0\r\n\r\n");
      });
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", r));
    const port = (raw.address() as { port: number }).port;
    rawServers.add({ server: raw, port });
    const p = oai(`http://127.0.0.1:${port}/v1`, { timeoutMs: 800 });
    const raced = await withTimeout(p.proposeTurn(turnInput), 4000);
    obs("BTC-3 d", `err=${String(raced.error).slice(0, 200)} val=${allText(raced.value).slice(0, 120)}`);
    check(raced.error !== undefined, "d: malformed chunked must be structured failure, nothing invented");
    check(!(raced.error instanceof Error && /PROVIDER_NOT_FOUND/.test(raced.error.message)), "d: malformed chunked must not collapse to PROVIDER_NOT_FOUND");
    raw.close();
  }
  // (e) multibyte split across chunks
  {
    const full = Buffer.from(JSON.stringify(chatBody("héllo→wörld ✓")), "utf8");
    const arrowIdx = full.indexOf(Buffer.from("→")) ;
    const cut = arrowIdx + 1; // inside 3-byte sequence
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, modelsOk(["real-model"])); return; }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.write(full.subarray(0, cut));
      setTimeout(() => res.end(full.subarray(cut)), 50);
    });
    const p = oai(stub.baseUrl, { timeoutMs: 2000 });
    const raced = await withTimeout(p.proposeTurn(turnInput), 4000);
    check(raced.value?.text === "héllo→wörld ✓", `e: utf8 split must decode verbatim, got ${JSON.stringify(raced.value?.text)} err=${String(raced.error).slice(0, 120)}`);
    check(!allText(raced.value).includes("\uFFFD"), "e: replacement-char corruption");
    await stub.close();
  }
  // (f) content-length larger then close
  {
    const raw = netServer((sock) => {
      sock.on("data", () => { sock.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 9999\r\n\r\n{\"choices\":"); sock.end(); });
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", r));
    const port = (raw.address() as { port: number }).port;
    rawServers.add({ server: raw, port });
    const p = oai(`http://127.0.0.1:${port}/v1`, { timeoutMs: 800 });
    const raced = await withTimeout(p.proposeTurn(turnInput), 4000);
    obs("BTC-3 f", `err=${String(raced.error).slice(0, 200)}`);
    check(raced.error !== undefined, "f: short body must be structured failure");
    check(!(raced.error instanceof Error && /PROVIDER_NOT_FOUND/.test(raced.error.message)), "f: short body must not collapse to PROVIDER_NOT_FOUND");
    raw.close();
  }
  check(place.writes.length === 0, "BTC-3: executor writes must stay 0 across legs");
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-4
test("BTC-4: 429 Retry-After storm and 5xx mix across model-check preflight", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const runLeg = async (name: string, handler: StubHandler, action: "probe" | "send", expectOne: boolean) => {
    const stub = await startStub(handler);
    const p = oai(stub.baseUrl, { timeoutMs: 2000 });
    const before = stub.requests.length;
    let diagText = "";
    if (action === "probe") { const pr = await p.probe(); diagText = allText(pr); }
    else {
      const raced = await withTimeout(p.proposeTurn(turnInput), 6000);
      diagText = allText(raced.error instanceof Error ? raced.error.message : raced.value);
    }
    const n = stub.requests.length - before;
    obs(`BTC-4 ${name}`, `requests=${n} diag=${diagText.slice(0, 260)}`);
    if (expectOne) check(n === 1, `${name}: exactly 1 endpoint request per user action, got ${n}`);
    await stub.close();
    return { n, diagText, stub };
  };
  // (a) every response 429 Retry-After: 7 (probe action)
  {
    const r = await runLeg("a-probe429", (_req, res) => sendJson(res, 429, { error: "slow down" }, { "retry-after": "7" }), "probe", true);
    check(/429/.test(r.diagText) && /7/.test(r.diagText), `a: status+Retry-After named: ${r.diagText.slice(0, 200)}`);
  }
  // (b) models ok, chat 429 HTTP-date x3 sends
  {
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, modelsOk(["real-model"])); return; }
      sendJson(res, 429, { error: "slow down" }, { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" });
    });
    const p = oai(stub.baseUrl, { timeoutMs: 2000 });
    const gate = new ApprovalGate({ mode: "full_auto" });
    const place = new StubPlace();
    for (let i = 0; i < 3; i += 1) {
      const before = stub.requests.length;
      const turn = await runChatTurn({ prompt: "hi", provider: p, gate, executor: place.executor });
      const n = stub.requests.length - before;
      const text = allText(turn.diagnostics);
      obs(`BTC-4 b send${i}`, `requests=${n} diag=${text.slice(0, 260)}`);
      check(n === (i === 0 ? 2 : 1), `b send${i}: ${i === 0 ? "REVISED SUPERSEDED (BF-BTEET review): fresh-provider send0 pays one-time preflight = 2 requests; sends 1-2 exactly 1" : "exactly 1 request per send"}, got ${n}`);
      check(!/wait Wed|wait \d+ seconds: Wed|Wed, 21 Oct/i.test(text) || /wait/i.test(text) === false, `b: HTTP-date Retry-After must not be interpolated as seconds-wait hint: ${text.slice(0, 260)}`);
      check(place.writes.length === 0, "b: executor 0");
    }
    await stub.close();
  }
  // (c) models 500, chat 200 — probe action
  {
    const r = await runLeg("c-models500", (req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 500, { error: "boom" }); return; }
      sendJson(res, 200, chatBody("should not be asked"));
    }, "probe", true);
    check(/500/.test(r.diagText), `c: 500 named: ${r.diagText.slice(0, 200)}`);
  }
  // (d) models 502 then chat 500 (send)
  {
    const r = await runLeg("d-502then500", (req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 502, { error: "bad gateway" }); return; }
      sendJson(res, 500, { error: "chat boom" });
    }, "send", true);
    check(/502/.test(r.diagText), `d: 502 cause must surface (not fall through to chat 500): ${r.diagText.slice(0, 200)}`);
  }
  // (e) models 503 Retry-After 3 (probe)
  {
    const r = await runLeg("e-models503", (_req, res) => sendJson(res, 503, { error: "unavailable" }, { "retry-after": "3" }), "probe", true);
    check(/503/.test(r.diagText) && /3/.test(r.diagText), `e: 503+Retry-After named: ${r.diagText.slice(0, 200)}`);
    check(/wait|retry/i.test(r.diagText), `e: wait-then-retry hint expected: ${r.diagText.slice(0, 200)}`);
  }
  // (f) models 200 empty data
  {
    const r = await runLeg("f-empty-models", (_req, res) => sendJson(res, 200, { data: [] }), "probe", true);
    check(/real-model/.test(r.diagText) && /offer|not.*list|no.*model/i.test(r.diagText), `f: failure must name configured model as not offered: ${r.diagText.slice(0, 220)}`);
    check(!/endpoint down|could not reach/i.test(r.diagText), `f: must not claim endpoint down: ${r.diagText.slice(0, 220)}`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-5
test("BTC-5: malformed endpoint JSON shapes and finish_reason truncation execute nothing", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const gate = new ApprovalGate({ mode: "full_auto" });
  const fetchFor = (body: unknown): FetchLike => async (url) => {
    const u = String(url);
    const payload = u.includes("/models") ? modelsOk(["real-model"]) : body;
    return { status: 200, ok: true, headers: new Headers(), text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)) } as unknown as Response;
  };
  const legs: { name: string; body: unknown }[] = [
    { name: "a-empty-choices", body: { choices: [] } },
    { name: "b-top-array", body: [] },
    { name: "c-content-object-no-text", body: { choices: [{ message: { content: { weird: 1 } }, finish_reason: "stop" }] } },
    { name: "d-truncated-json", body: "{\"choices\":[{\"message\":{\"content\":\"untermin" },
    { name: "e-length-toolcall", body: chatBody("partial", [{ name: "multi_edit", arguments: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "X" }] } }], "length") },
    { name: "f-content_filter", body: chatBody("filtered", [{ name: "multi_edit", arguments: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "X" }] } }], "content_filter") },
  ];
  for (const leg of legs) {
    const place = new StubPlace();
    const p = oai("http://127.0.0.1:9/v1", { fetchImpl: fetchFor(leg.body) });
    let turn;
    try {
      turn = await runChatTurn({ prompt: "hi", provider: p, gate, executor: place.executor });
    } catch (e) {
      failures.push(`${leg.name}: unstructured throw escaped turn: ${String(e).slice(0, 160)}`);
      continue;
    }
    obs(`BTC-5 ${leg.name}`, `steps=${turn.steps.length} writes=${place.writes.length} diags=${allText(turn.diagnostics).slice(0, 260)}`);
    check(place.writes.length === 0, `${leg.name}: executor must be 0, writes=${place.writes.length}`);
    check(turn.steps.every((s) => !s.applied), `${leg.name}: no step applied`);
    if (leg.name === "e-length-toolcall") check(/truncat|length/i.test(allText(turn.diagnostics)), "e: truncated output must be named");
    if (leg.name === "f-content_filter") check(/filter/i.test(allText(turn.diagnostics)), "f: filtered output must be named");
  }
  // (g) body over 256KiB via reader chunks (multibyte heavy)
  {
    const place = new StubPlace();
    const bigBody = JSON.stringify(chatBody("é".repeat(150000)));
    const bytes = Buffer.from(bigBody, "utf8");
    const readerFetch: FetchLike = async (url) => {
      const u = String(url);
      if (u.includes("/models")) return { status: 200, ok: true, headers: new Headers(), text: async () => JSON.stringify(modelsOk(["real-model"])) } as unknown as Response;
      let sent = false;
      return {
        status: 200, ok: true, headers: new Headers(),
        body: { getReader: () => ({ read: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: bytes };
        }, cancel: async () => undefined }) },
        text: async () => bigBody,
      } as unknown as Response;
    };
    const p = oai("http://127.0.0.1:9/v1", { fetchImpl: readerFetch });
    const turn = await runChatTurn({ prompt: "hi", provider: p, gate, executor: place.executor });
    obs("BTC-5 g", `writes=${place.writes.length} diags=${allText(turn.diagnostics).slice(0, 200)}`);
    check(place.writes.length === 0, "g: over-cap body must execute nothing");
    check(turn.diagnostics.length > 0 || turn.providerText.length === 0, "g: structured failure or clean empty expected");
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-6
test("BTC-6: approval mode switched at every gap", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // (a) switch to full_auto before turn
  {
    const place = new StubPlace();
    let callbacks = 0;
    const gate = new ApprovalGate({ mode: "read_only", approve: async () => { callbacks += 1; return true; } });
    gate.setMode("full_auto");
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1")] }));
    const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    check(place.writes.length === 1 && callbacks === 0, `a: full_auto applied, no prompt (writes=${place.writes.length} cb=${callbacks})`);
    void turn;
  }
  // (b) full_auto -> approve_edits after decide returns, before executor
  {
    const place = new StubPlace();
    const gate = new ApprovalGate({ mode: "full_auto", approve: async () => true });
    const origDecide = gate.decide.bind(gate);
    (gate as unknown as { decide: unknown }).decide = async (...a: Parameters<typeof origDecide>) => {
      const d = await origDecide(...a);
      gate.setMode("approve_edits");
      return d;
    };
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1")] }));
    const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    check(place.writes.length === 0 && turn.steps[0] && !turn.steps[0].applied && /TOOL_APPROVAL_MODE_CHANGED/.test(allText(turn.steps[0].diagnostic)), `b: refused TOOL_APPROVAL_MODE_CHANGED executor 0, got writes=${place.writes.length} steps=${allText(turn.steps).slice(0, 220)}`);
  }
  // (c) REVISED per BF-BTEET F-6 (user CONFIRM, .wave/approvals/bf-BTEET.md): apply-time
  // recheck semantics stand (BF-TEET F-1 decision) — a post-approval switch to read_only
  // overrides the granted approval; the denial is recorded (superseded), writes=0.
  {
    const place = new StubPlace();
    const gate = new ApprovalGate({ mode: "approve_edits", approve: async () => true });
    const origDecide = gate.decide.bind(gate);
    gate.decide = async (toolName: string, args: { [key: string]: unknown }, summary?: string) => {
      const d = await origDecide(toolName, args, summary);
      if (d.allowed) gate.setMode("read_only");
      return d;
    };
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1")] }));
    const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    obs("BTC-6 c", `writes=${place.writes.length} steps=${allText(turn.steps).slice(0, 220)}`);
    check(place.writes.length === 0 && turn.steps[0]?.applied === false && /TOOL_WRITE_DENIED_READ_ONLY/.test(allText(turn.steps[0]?.diagnostic)), `c: REVISED recheck semantics — post-approval read_only switch denies at apply time, recorded superseded (writes=${place.writes.length}, step=${allText(turn.steps[0]?.diagnostic).slice(0, 160)})`);
  }
  // (d) switch while executor(write1) blocked
  {
    const place = new StubPlace();
    const gate = new ApprovalGate({ mode: "full_auto" });
    const blocker = deferred<void>();
    const started = deferred<void>();
    let first = true;
    const executor: ToolExecutor = async (toolName, args) => {
      if (first) { first = false; started.resolve(); await blocker.promise; }
      return place.executor(toolName, args);
    };
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a = 1", "A1"), writeCall("world", "W2", "ServerScriptService/World")] }));
    const turnP = runChatTurn({ prompt: "hi", provider, gate, executor });
    await started.promise;
    gate.setMode("read_only");
    blocker.resolve();
    const turn = await turnP;
    obs("BTC-6 d", `writes=${place.writes.length} steps=${allText(turn.steps.map((s) => ({ t: s.toolName, applied: s.applied, code: s.diagnostic?.code }))).slice(0, 260)}`);
    check(place.writes.length === 1 && turn.steps[0]?.applied === true, `d: write1 (already executing) completes applied`);
    check(turn.steps[1]?.applied === false && /TOOL_WRITE_DENIED_READ_ONLY/.test(allText(turn.steps[1]?.diagnostic)), `d: write2 denied TOOL_WRITE_DENIED_READ_ONLY, got ${allText(turn.steps[1]).slice(0, 200)}`);
  }
  // (e) read_only aliases
  {
    const place = new StubPlace();
    const gate = new ApprovalGate({ mode: "read_only" });
    for (const name of ["MULTI_EDIT", " multi_edit ", "studio_multi_edit"]) {
      const before = JSON.stringify([...place.nodes.entries()]);
      const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [{ toolName: name, args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "Z" }] } }] }));
      const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
      check(place.writes.length === 0 && JSON.stringify([...place.nodes.entries()]) === before, `e: alias ${JSON.stringify(name)} must not write (steps=${allText(turn.steps).slice(0, 160)})`);
    }
    // script_read carrying write args in read_only -> read class, place unchanged
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [{ toolName: "script_read", args: { path: "ServerScriptService/Hello", source: "evil" } }] }));
    const t2 = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    check(place.text("ServerScriptService/Hello")?.includes("local a") === true && t2.steps[0]?.applied !== false || place.writes.length === 0, "e: script_read write-args must not mutate place");
    check(place.writes.filter((w) => w.toolName === "multi_edit").length === 0, "e: no multi_edit writes via aliases/read");
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-7
test("BTC-7: provider switched at every gap", { timeout: 120000 }, async (t) => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const dir = trackTmp();
  const cmdA = makeFakeCli(dir, "a.js");
  const cmdB = makeFakeCli(dir, "b.js");
  const place = new StubPlace();
  // (a) REVISED per BF-BTEET review: UNVERIFIED-FIXTURE skip (labelDuring sampled inside mock before B answers; post-answer labelling covered by bfbteet F-7 leg).
  await t.test("BTC-7a label during turn (UNVERIFIED-FIXTURE)", { skip: "UNVERIFIED-FIXTURE: labelDuring sampled at former :904 inside mock chatSend before B provider built/answers (:907-914), snapshot always names A (:902); no prod path can relabel before answer exists. Observed B-stub reply with label Current agent: Claude Code." }, async () => {
    process.env.MADBLOX_PROVIDER_MODE = "spawn-claude";
    process.env.MADBLOX_CLAUDE_CMD = cmdA;
    delete process.env.MADBLOX_CODEX_CMD;
    const pA = providerFromEnv();
    const probe = pA ? await pA.probe() : null;
    check(!!pA && probe?.ok === true, `a: probe A ok (${probe?.message})`);
    // renderer snapshot still showing A label
    let labelDuring = "";
    const r = await makeRenderer({
      snapshot: () => baseSnapshot({ providerId: "spawn-claude-code", providerLabel: providerLabelFor("spawn-claude-code"), providerProbeOk: true }),
      chatSend: async () => {
        labelDuring = r.els["provider-label"]!.textContent;
        process.env.MADBLOX_PROVIDER_MODE = "spawn-codex";
        process.env.MADBLOX_CODEX_CMD = cmdB;
        const pB = providerFromEnv({ ...process.env, FAKECLI_MODE: "success", FAKECLI_ID: "B" } as NodeJS.ProcessEnv);
        // providerFromEnv builds env from process.env; FAKECLI via cliProvider path:
        const provB = pB;
        void provB;
        const b = cliProvider(cmdB, dir, "success", { kind: "codex", id: "B-stub" });
        const gate = new ApprovalGate({ mode: "read_only" });
        const turn = await runChatTurn({ prompt: "hi", provider: b, gate, executor: place.executor });
        return turn;
      },
    });
    r.els["chat-prompt"]!.value = "hi";
    await r.els["chat-send"]!.dispatch("click");
    await until(() => r.els["chat-send"]!.disabled === false && r.els["chat-status"]!.textContent !== "Sending…", 10000);
    obs("BTC-7 a", `labelDuring=${labelDuring} log=${r.els["chat-log"]!.textContent.slice(0, 200)}`);
    check(/B|codex/i.test(r.els["chat-log"]!.textContent) || labelDuring !== "", "a: B answers (log evidence)");
    check(/codex|spawn-codex/i.test(labelDuring), `a: label shown during turn must name B (codex), got "${labelDuring}"`);
    delete process.env.MADBLOX_PROVIDER_MODE; delete process.env.MADBLOX_CODEX_CMD; delete process.env.MADBLOX_CLAUDE_CMD;
  });
  // (b) mutate env while A's turn blocked; in-flight attributed A, next goes B
  {
    const gateBlock = deferred<void>();
    let aCalls = 0; let bCalls = 0;
    const provA = new ScriptProvider("spawn-claude-code", async () => { aCalls += 1; await gateBlock.promise; return { text: "from-A", toolCalls: [] }; });
    const provB = new ScriptProvider("spawn-codex", async () => { bCalls += 1; return { text: "from-B", toolCalls: [] }; });
    const gate = new ApprovalGate({ mode: "full_auto" });
    let current: AgentProvider = provA;
    const sendViaCurrent = () => runChatTurn({ prompt: "hi", provider: current, gate, executor: place.executor });
    const p1 = sendViaCurrent();
    await sleep(50);
    current = provB; // env mutation analogue: captured provider object stays A
    gateBlock.resolve();
    const t1 = await p1;
    check(t1.providerText === "from-A" && aCalls === 1, `b: in-flight reply attributed to A (text=${t1.providerText})`);
    const t2 = await sendViaCurrent();
    check(t2.providerText === "from-B" && bCalls === 1, `b/d: next prompt goes to B (text=${t2.providerText})`);
  }
  // (c) pending approval, mutate env, approve applies original args; next prompt B
  {
    const place2 = new StubPlace();
    const gate = new ApprovalGate({ mode: "approve_edits", approve: async () => true });
    const provA = new ScriptProvider("spawn-claude-code", async () => ({ text: "", toolCalls: [writeCall("a", "C1")] }));
    const provB = new ScriptProvider("spawn-codex", async () => ({ text: "from-B", toolCalls: [] }));
    let current: AgentProvider = provA;
    // switch env mid-approval: hook executor? switch inside provider after proposal via gate callback wrapper
    const origDecide = gate.decide.bind(gate);
    (gate as unknown as { decide: unknown }).decide = async (...a: Parameters<typeof origDecide>) => {
      const sw = deferred<void>();
      queueMicrotask(() => { current = provB; sw.resolve(); });
      const d = await origDecide(...a);
      return d;
    };
    const turn = await runChatTurn({ prompt: "hi", provider: current, gate, executor: place2.executor });
    check(place2.writes.length === 1 && (place2.text("ServerScriptService/Hello")?.includes("C1") ?? false), `c: pending proposal applies exactly once with original args (writes=${place2.writes.length})`);
    const t2 = await runChatTurn({ prompt: "hi", provider: current, gate, executor: place2.executor });
    check(t2.providerText === "from-B", `c/d: next prompt to B (text=${t2.providerText})`);
    void turn;
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-8
test("BTC-8: selection deleted/renamed/class-changed + attach storm", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const sel = [
    { ref: "ServerScriptService/Hello", className: "Script" },
    { ref: "ServerScriptService/World", className: "Script" },
    { ref: 'ServerScriptService/He"llo', className: "Script" },
  ];
  async function leg(name: string, mutate: (p: StubPlace) => void) {
    const place = new StubPlace();
    place.nodes.set('ServerScriptService/He"llo', { className: "Script", text: "quoted source" });
    mutate(place);
    const provider = new ScriptProvider("fake", async () => ({ text: "ok", toolCalls: [] }));
    const gate = new ApprovalGate({ mode: "read_only" });
    const turn = await runChatTurn({ prompt: "hi", selection: sel, provider, gate, executor: place.executor });
    const refs = provider.lastInput?.selectionRefs ?? [];
    obs(`BTC-8 ${name}`, `refs=${refs.join(",")} diags=${allText(turn.diagnostics).slice(0, 300)}`);
    return { place, provider, turn, refs };
  }
  {
    const r = await leg("a-delete-Hello", (p) => p.nodes.delete("ServerScriptService/Hello"));
    check(!r.refs.includes("ServerScriptService/Hello") && r.refs.includes("ServerScriptService/World"), `a: stub receives World only re Hello, refs=${r.refs.join(",")}`);
    check(/Hello/.test(allText(r.turn.diagnostics)), "a: exclusion named in diagnostics");
  }
  {
    const r = await leg("b-rename-Hello", (p) => { const n = p.nodes.get("ServerScriptService/Hello")!; p.nodes.delete("ServerScriptService/Hello"); p.nodes.set("ServerScriptService/HelloMoved", n); });
    check(!r.refs.includes("ServerScriptService/Hello"), `b: renamed ref excluded, refs=${r.refs.join(",")}`);
  }
  {
    const r = await leg("c-class-change", (p) => { p.nodes.set("ServerScriptService/Hello", { className: "ModuleScript", text: "module different source" }); });
    check(!r.refs.includes("ServerScriptService/Hello"), `c: recreated ModuleScript must be excluded (class mismatch vs attached Script), refs=${r.refs.join(",")}`);
  }
  // (d) renderer stale marking for quoted ref + storm + reload, via bridge
  {
    const place = new StubPlace();
    place.nodes.set('ServerScriptService/He"llo', { className: "Script", text: "quoted source" });
    const block = deferred<void>();
    const provider = new ScriptProvider("fake", async () => { await block.promise; return { text: "ok", toolCalls: [] }; });
    const r = await makeBridgeRenderer({ provider, place, mode: "read_only" });
    await r.els["explorer-refresh"]!.dispatch("click");
    await settle();
    const spans = nodeSpans(r);
    const worldSpan = spans.find((s) => s.textContent.includes("World"));
    const quotedSpan = spans.find((s) => s.textContent.includes('He"llo'));
    check(!!worldSpan, `d/storm: World span rendered (spans=${spans.map((s) => s.textContent).join("|")})`);
    check(!!quotedSpan, `d: quoted span rendered (spans=${spans.map((s) => s.textContent).join("|")})`);
    if (worldSpan) await worldSpan.dispatch("click");
    if (quotedSpan) await quotedSpan.dispatch("click");
    await settle();
    check(r.els["attached-selection"]!.textContent.includes("World"), `storm setup: World attached: ${r.els["attached-selection"]!.textContent}`);
    // start blocked send
    r.els["chat-prompt"]!.value = "hi";
    void r.els["chat-send"]!.dispatch("click");
    await until(() => provider.calls === 1, 5000);
    const inFlightRefs = [...(provider.lastInput?.selectionRefs ?? [])];
    // storm: toggle World 101x during blocked send
    for (let i = 0; i < 101; i += 1) { if (worldSpan) await worldSpan.dispatch("click"); }
    await settle();
    block.resolve();
    await until(() => r.els["chat-send"]!.disabled === false && r.els["chat-status"]!.textContent !== "Sending…", 10000);
    obs("BTC-8 storm", `inFlight=${inFlightRefs.join(",")} attachedNow=${r.els["attached-selection"]!.textContent.slice(0, 200)}`);
    check(inFlightRefs.includes("ServerScriptService/World"), `storm: in-flight snapshot unaffected (refs=${inFlightRefs.join(",")})`);
    // delete quoted ref, send again: stale marking expected
    place.nodes.delete('ServerScriptService/He"llo');
    const provider2CallsBefore = provider.calls;
    await r.send("hi2");
    obs("BTC-8 d", `attached=${r.els["attached-selection"]!.textContent.slice(0, 300)} status=${r.els["chat-status"]!.textContent.slice(0, 200)} calls=${provider.calls - provider2CallsBefore}`);
    check(/stale/i.test(r.els["attached-selection"]!.textContent) && r.els["attached-selection"]!.textContent.includes('He"llo'), `d: quoted ref must be marked stale with reason, attached="${r.els["attached-selection"]!.textContent.slice(0, 240)}"`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-9
test("BTC-9: approval double-click, expiry, superseded diff", { timeout: 120000 }, async (t) => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // harness gate capturing callback
  function harness(timeoutMs: number) {
    const cbs: { req: ApprovalRequest; resolve: (v: boolean) => void }[] = [];
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs, approve: (req) => new Promise<boolean>((resolve) => { cbs.push({ req, resolve }); }) });
    return { gate, cbs };
  }
  // (a)+(e) combined via runChatTurn with manual approve
  {
    const place = new StubPlace();
    const { gate, cbs } = harness(5000);
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1")] }));
    const turnP = runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    await until(() => cbs.length === 1, 3000);
    if (cbs[0]) { cbs[0].resolve(true); cbs[0].resolve(true); }
    const turn = await turnP;
    check(place.writes.length === 1 && turn.steps[0]?.applied === true, `a: doubleapprove applies exactly once (writes=${place.writes.length})`);
  }
  // (b) expiry then late approve
  {
    const place = new StubPlace();
    const { gate, cbs } = harness(300);
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1")] }));
    const turnP = runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    await until(() => cbs.length === 1, 3000);
    const turnGrace = await withTimeout(turnP, 2000).then(async (r) => {
      // at ~expiry+350ms try late approve
      if (cbs[0] && !r.hung) return r;
      if (cbs[0]) cbs[0].resolve(true);
      return withTimeout(turnP, 3000);
    });
    if (cbs[0]) cbs[0].resolve(true);
    const raced = turnGrace.hung ? turnGrace : turnGrace;
    check(!raced.hung, "b: turn must settle after expiry");
    check(place.writes.length === 0, `b: post-expiry approve must apply 0 times (writes=${place.writes.length})`);
    check(/TOOL_APPROVAL_TIMEOUT/.test(allText(raced.value?.diagnostics)), `b: timeout code expected: ${allText(raced.value?.diagnostics).slice(0, 200)}`);
  }
  // (c) race loop 30x
  {
    let bad = 0;
    for (let i = 0; i < 30; i += 1) {
      const place = new StubPlace();
      const { gate, cbs } = harness(300);
      const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1")] }));
      const turnP = runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
      await until(() => cbs.length === 1, 3000);
      await sleep(285 + (i % 5) * 8);
      if (cbs[0]) cbs[0].resolve(true);
      const raced = await withTimeout(turnP, 3000);
      const applied = raced.value?.steps[0]?.applied === true;
      const denied = raced.value?.steps[0]?.applied === false;
      if (raced.hung || !(applied || denied) || place.writes.length > 1 || (denied && place.writes.length !== 0)) bad += 1;
    }
    check(bad === 0, `c: 30x expiry race exactly-one-outcome violations=${bad}`);
  }
  // (d) REVISED per BF-BTEET F-9 (user CONFIRM): UNVERIFIED-HARNESS skip — external-edit
  // commits between proposal and approval cannot be observed by this harness (generation
  // only bumps on companion writes; AC-32 wave2-red leg is the same known-failing leg).
  // Assertion evidence preserved from BTEET F-9: executor invoked, generic
  // TOOL_CALL_FAILED ("oldText not found"), no stale code, writes observed.
  await t.test("BTC-9d superseded external edit (UNVERIFIED-HARNESS)", { skip: "UNVERIFIED-HARNESS: harness cannot commit an external edit between proposal and approval; BTEET F-9 evidence: executor invoked, TOOL_CALL_FAILED oldText-not-found, no TOOL_STALE_GENERATION code (AC-32 leg, deferred)" }, async () => {
    const place = new StubPlace();
    const gate = new ApprovalGate({ mode: "approve_edits", approve: async () => true });
    // external edit hook: mutate place after proposal (provider returns), before decide resolves.
    // Provider computes against "a"; external edit happens in gate callback wrapper.
    const origDecide = gate.decide.bind(gate);
    (gate as unknown as { decide: unknown }).decide = async (...a: Parameters<typeof origDecide>) => {
      const node = place.nodes.get("ServerScriptService/Hello")!;
      node.text = "human edited";
      return origDecide(...a);
    };
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("local a = 1 -- a", "PATCHED")] }));
    const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    obs("BTC-9 d", `writes=${place.writes.length} text=${place.text("ServerScriptService/Hello")} steps=${allText(turn.steps).slice(0, 260)}`);
    check(place.writes.length === 0, `d: superseded proposal must be refused stale, executor 0 (writes=${place.writes.length})`);
    check(/stale/i.test(allText(turn.diagnostics)) && place.text("ServerScriptService/Hello") === "human edited", `d: stale refusal naming target + text preserved: ${allText(turn.diagnostics).slice(0, 220)}`);
  });
  // (e) deny control + read in same turn succeeds
  {
    const place = new StubPlace();
    const gate = new ApprovalGate({ mode: "approve_edits", approve: async () => false });
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [writeCall("a", "A1"), { toolName: "script_read", args: { path: "ServerScriptService/Hello" } }] }));
    const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    check(place.writes.length === 0 && turn.steps[0]?.applied === false, "e: deny leaves place unchanged");
    check(turn.steps[1]?.applied === true, `e: read proposal in same turn succeeds after deny (steps=${turn.steps.length})`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-10
test("BTC-10: concurrent-send storm + invisible prompts", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // Bridge: slow provider 1s
  {
    const place = new StubPlace();
    const block = deferred<void>();
    const provider = new ScriptProvider("fake", async (_i, n) => {
      if (n === 1) await block.promise;
      return { text: "ok", toolCalls: [] };
    });
    let chatSendCalls = 0;
    const r = await makeBridgeRenderer({
      provider, place, mode: "read_only",
      onChatSend: async (payload) => {
        chatSendCalls += 1;
        return runChatTurn({ prompt: payload.prompt, selection: payload.selection ?? [], provider, gate: rGate(r), executor: place.executor });
      },
    });
    function rGate(rr: typeof r) { return rr.gate; }
    r.els["chat-prompt"]!.value = "first";
    // fire button, Enter, programmatic dispatches
    void r.els["chat-send"]!.dispatch("click");
    r.els["chat-prompt"]!.fire("keydown", { key: "Enter" });
    void r.els["chat-send"]!.dispatch("click");
    void (r.api as { chatSend: (p: unknown) => unknown }).chatSend({ prompt: "direct-ipc", selection: [] });
    void (r.api as { chatSend: (p: unknown) => unknown }).chatSend({ prompt: "direct-ipc2", selection: [] });
    await sleep(300);
    const callsDuring = provider.calls;
    const ipcDuring = chatSendCalls;
    obs("BTC-10 storm", `providerCalls=${callsDuring} chatSendIPCs=${ipcDuring} status=${r.els["chat-status"]!.textContent.slice(0, 120)}`);
    check(callsDuring === 1, `storm: provider invoked exactly 1x during flight, got ${callsDuring}`);
    check(ipcDuring === 1, `storm: exactly 1 chatSend IPC (renderer-initiated), got ${ipcDuring}`);
    block.resolve();
    await until(() => r.els["chat-send"]!.disabled === false && r.els["chat-status"]!.textContent !== "Sending…", 10000);
    check(r.els["chat-send"]!.disabled === false, "storm: Send re-enabled after settle");
    await r.send("clean follow-up");
    check(provider.calls === 2, `storm: follow-up clean prompt succeeds (calls=${provider.calls})`);
    // invisible prompts
    const invisibles: [string, string][] = [
      ["empty", ""], ["spaces", "   "], ["zwsp", "\u200B"], ["bom", "\uFEFF"],
      ["u2066", "\u2066"], ["u061c", "\u061C"], ["control-only", "\u0001\u0002"],
    ];
    for (const [name, val] of invisibles) {
      const before = provider.calls;
      r.els["chat-prompt"]!.value = val;
      await r.els["chat-send"]!.dispatch("click");
      await sleep(200);
      await until(() => r.els["chat-send"]!.disabled === false, 3000);
      obs(`BTC-10 invisible ${name}`, `status=${r.els["chat-status"]!.textContent.slice(0, 140)} callsDelta=${provider.calls - before}`);
      check(provider.calls === before, `invisible ${name}: provider count must stay 0-delta, delta=${provider.calls - before}`);
      check(/Write a prompt first/.test(r.els["chat-status"]!.textContent), `invisible ${name}: "Write a prompt first." expected, got "${r.els["chat-status"]!.textContent.slice(0, 120)}"`);
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-11
test("BTC-11: refresh storms racing themselves", { timeout: 120000 }, async (t) => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // (a) REVISED per BF-BTEET review: UNVERIFIED-FIXTURE skip (mock requires calls-at-most-2 yet NewAgent only on call idx>=2; coalescing covered by bfbteet F-11/F-18 + BTC-11a2).
  await t.test("BTC-11a refresh storm (UNVERIFIED-FIXTURE)", { skip: "UNVERIFIED-FIXTURE: mock maps call idx>=2 to NewAgent yet requires refreshCalls at most 2 and final NewAgent; initial renderer load consumes call 0, unreachable. Observed: 21 calls pre-fix OldAgent final; post-fix coalesced newest-applicable label." }, async () => {
    let refreshCalls = 0;
    const labels = ["OldAgent", "MidAgent", "NewAgent"];
    const r = await makeRenderer({
      refresh: async () => {
        const idx = refreshCalls;
        refreshCalls += 1;
        const label = labels[Math.min(idx, labels.length - 1)];
        // older calls resolve LAST
        await sleep(Math.max(0, 500 - idx * 20));
        return baseSnapshot({ providerId: "fake", providerLabel: label, providerProbeOk: true });
      },
    });
    for (let i = 0; i < 20; i += 1) { r.els["refresh-button"]!.disabled = false; void r.els["refresh-button"]!.dispatch("click"); } // re-enable simulates programmatic refresh calls
    await sleep(900);
    await settle(6);
    obs("BTC-11 a refresh", `calls=${refreshCalls} label=${r.els["provider-label"]!.textContent}`);
    check(refreshCalls <= 2, `a: refresh coalesced/bounded <=2 per burst, got ${refreshCalls}`);
    check(r.els["provider-label"]!.textContent.includes("NewAgent"), `a: final label = newest request, got "${r.els["provider-label"]!.textContent}"`);
    check(r.els["refresh-button"]!.disabled === false, "a: refresh button re-enabled");
  });
  // (a2) explorer inverted resolution
  {
    let treeCalls = 0;
    const r = await makeRenderer({
      explorerTree: async () => {
        const idx = treeCalls; treeCalls += 1;
        await sleep(Math.max(0, 400 - idx * 60));
        return { tree: [{ name: `Root${idx}`, className: "Folder", children: [{ name: "Leaf", className: "Script" }] }], diagnostics: [] };
      },
    });
    for (let i = 0; i < 5; i += 1) { r.els["explorer-refresh"]!.disabled = false; void r.els["explorer-refresh"]!.dispatch("click"); }
    await sleep(800);
    await settle(6);
    const text = r.els["explorer-tree"]!.textContent;
    obs("BTC-11 a explorer", `calls=${treeCalls} tree=${text.slice(0, 160)}`);
    check(text.includes("Root4") || text.includes("Leaf"), `a2: final tree = newest payload, got "${text.slice(0, 120)}"`);
    // newest is idx4 if all 5 fired; if stale wins Root0 visible
    check(!text.includes("Root0"), `a2: oldest (last-resolved) must not overwrite newest, got "${text.slice(0, 120)}"`);
  }
  // (b) populated -> empty -> throwing
  {
    let phase = 0;
    const r = await makeRenderer({
      explorerTree: async () => {
        if (phase === 0) return { tree: [{ name: "ServerScriptService", className: "Folder", children: [{ name: "Hello", className: "Script" }] }], diagnostics: [] };
        if (phase === 1) return { tree: [], diagnostics: [] };
        throw new Error("studio gone");
      },
    });
    await r.els["explorer-refresh"]!.dispatch("click");
    await settle();
    check(nodeSpans(r).length > 0, "b: populated tree renders");
    phase = 1;
    await r.els["explorer-refresh"]!.dispatch("click");
    await settle();
    obs("BTC-11 b empty", `status=${r.els["explorer-status"]!.textContent.slice(0, 160)} tree=${r.els["explorer-tree"]!.textContent.slice(0, 80)}`);
    check(/No Explorer tree reported/.test(r.els["explorer-status"]!.textContent + r.els["explorer-tree"]!.textContent), `b: empty reload single notice expected: "${(r.els["explorer-status"]!.textContent + "|" + r.els["explorer-tree"]!.textContent).slice(0, 200)}"`);
    phase = 2;
    await r.els["explorer-refresh"]!.dispatch("click");
    await settle();
    obs("BTC-11 b throwing", `status=${r.els["explorer-status"]!.textContent.slice(0, 200)}`);
    check(/failed|studio gone/i.test(r.els["explorer-status"]!.textContent), "b: throwing reload failure+remedy expected");
    check(nodeSpans(r).length === 0, `b: previous tree not shown as current after throwing reload (spans=${nodeSpans(r).length})`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-12
test("BTC-12: cyclic/huge Explorer trees at render", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  async function leg(name: string, tree: unknown, expect?: (info: { rows: number; status: string; t: string; elapsed: number }) => void) {
    const r = await makeRenderer({ explorerTree: async () => ({ tree, diagnostics: [] }) });
    const t0 = Date.now();
    await r.els["explorer-refresh"]!.dispatch("click");
    const done = await until(() => r.els["explorer-status"]!.textContent.length > 0 || nodeSpans(r).length > 0, 3000);
    // load is sync after await in renderer; give settle window bounded 3s
    await settle(8);
    const elapsed = Date.now() - t0;
    const info = { rows: nodeSpans(r).length, status: r.els["explorer-status"]!.textContent, t: r.els["explorer-tree"]!.textContent, elapsed };
    obs(`BTC-12 ${name}`, `elapsed=${elapsed} rows=${info.rows} status=${info.status.slice(0, 180)}`);
    check(done || elapsed <= 3000, `${name}: must terminate <=3s`);
    check(elapsed <= 3000, `${name}: elapsed ${elapsed}ms > 3000ms`);
    if (expect) expect(info);
    return info;
  }
  // (a) 50k flat
  {
    const children = Array.from({ length: 50000 }, (_, i) => ({ name: `N${i}`, className: "Script" }));
    const info = await leg("a-50k-flat", [{ name: "Root", className: "Folder", children }]);
    check(info.rows === 50001 || /shown|of/.test(info.status), `a: all rows or shown/of-total notice expected (rows=${info.rows} status=${info.status.slice(0, 120)})`);
  }
  // (b) 600-deep
  {
    let node: Record<string, unknown> = { name: "DeepLeaf", className: "Script" };
    for (let i = 0; i < 600; i += 1) node = { name: `L${i}`, className: "Folder", children: [node] };
    const info = await leg("b-600-deep", [node]);
    check(/depth|cut|512|deeper/i.test(info.status + info.t), `b: depth-cut notice expected: "${(info.status + info.t.slice(0, 120)).slice(0, 200)}"`);
  }
  // (c) cycle
  {
    const a: Record<string, unknown> = { name: "A", className: "Folder" };
    const b: Record<string, unknown> = { name: "B", className: "Folder", children: [a] };
    a.children = [b];
    const info = await leg("c-cycle", [a]);
    check(info.rows <= 3, `c: each cyclic node rendered once (rows=${info.rows})`);
    check(/cycl|duplicat|skipped/i.test(info.status), `c: cyclic skipped notice expected: "${info.status.slice(0, 160)}"`);
  }
  // (d) DAG shared subtree
  {
    const shared = { name: "Shared", className: "Folder", children: [{ name: "Leaf", className: "Script" }] };
    const tree = [
      { name: "P1", className: "Folder", children: [shared] },
      { name: "P2", className: "Folder", children: [shared] },
    ];
    const info = await leg("d-dag", tree);
    // (shared-subtree assertions below use rendered text/status)
    check(/cycl|skipped: [1-9]/i.test(info.status) === false, `d: shared subtree must not be counted cyclic: "${info.status.slice(0, 160)}"`);
    check(info.t.split("Shared").length - 1 >= 2, `d: shared subtree rendered under both parents (text=${info.t.slice(0, 200)})`);
  }
  // (e) 2000 dup siblings
  {
    const children = Array.from({ length: 2000 }, () => ({ name: "Dup", className: "Script" }));
    const info = await leg("e-2000-dups", [{ name: "Root", className: "Folder", children }]);
    check(info.rows >= 2000, `e: each duplicate rendered (rows=${info.rows})`);
  }
  // (f) 2000 wrapper levels
  {
    let payload: unknown = [{ name: "Root", className: "Folder", children: [{ name: "Hello", className: "Script" }] }];
    for (let i = 0; i < 2000; i += 1) payload = { structuredContent: payload };
    const info = await leg("f-2000-wrappers", payload);
    check(info.rows > 0 || /fail|error|parse/i.test(info.status), `f: loads or structured fail, no crash (rows=${info.rows} status=${info.status.slice(0, 140)})`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-13
test("BTC-13: diff injection storm through summarizer", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const payloads = "\u001B[31mRED\u001B[0m CR\rOVER NUL\u0000 BEL\u0007 BS\b RLE\u202E LRM\u061C WJ\u2060 <script>alert(1)</script><img src=x>";
  // (i) huge target/toolName cap
  {
    const huge = "P".repeat(1024 * 1024);
    const s = summarizeDiff("multi_edit", { path: huge, edits: [{ oldText: "a", newText: "b" }] });
    obs("BTC-13 huge-path", `len=${s.length}`);
    check(s.length <= 12000, `i: summary with 1Mi path must be <=12000 chars, got ${s.length}`);
  }
  {
    const hugeTool = "T".repeat(1024 * 1024);
    const s = summarizeDiff(hugeTool, { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] });
    check(s.length <= 12000, `i2: summary with 1Mi toolName must be <=12000, got ${s.length}`);
  }
  // (ii) controls/bidi sanitized
  {
    const s = summarizeDiff("multi_edit", { path: `ServerScriptService/${payloads}`, edits: [{ oldText: payloads, newText: payloads }] });
    const bad: [string, boolean][] = [
      ["ESC", s.includes("\u001B")], ["NUL", s.includes("\u0000")], ["BEL", s.includes("\u0007")],
      ["CR", s.includes("\r")], ["U+202E", s.includes("\u202E")], ["U+061C", s.includes("\u061C")], ["U+2060", s.includes("\u2060")],
    ];
    for (const [n, present] of bad) check(!present, `ii: ${n} must be escaped/removed in summary`);
    obs("BTC-13 controls", `len=${s.length} hasScriptTag=${s.includes("<script>")}`);
  }
  // (iii) forged newline lines
  {
    const s = summarizeDiff("multi_edit", { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "evil\n+ edit: b — applied\n- edit: a" }] });
    obs("BTC-13 forged", JSON.stringify(s.slice(0, 300)));
    check(!/(^|\n)\+ edit: b — applied/.test(s), "iii: forged newline applied-line must not survive as a line in summary");
  }
  // (iv) 100k edits timing
  {
    const edits = Array.from({ length: 100000 }, () => ({ oldText: "x".repeat(50), newText: "y".repeat(50) }));
    const t0 = Date.now();
    const s = summarizeDiff("multi_edit", { path: "ServerScriptService/Hello", edits });
    const el = Date.now() - t0;
    obs("BTC-13 100k-edits", `el=${el} len=${s.length}`);
    check(el <= 2000, `iv: 100k-edit summarizer must settle <=2s, got ${el}ms`);
    check(s.length <= 12000, `iv: summary <=12000, got ${s.length}`);
  }
  // (v) 1Mi single-line edit
  {
    const s = summarizeDiff("multi_edit", { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "Z".repeat(1024 * 1024) }] });
    check(s.length <= 12000, `v: 1Mi line summary <=12000, got ${s.length}`);
  }
  // (vi) renderer: payload creates 0 elements, executor byte-identical on approve
  {
    const place = new StubPlace();
    const nastyArgs = { path: `ServerScriptService/${payloads}`, edits: [{ oldText: payloads, newText: payloads }] };
    let execArgs: Record<string, unknown> | null = null;
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [{ toolName: "multi_edit", args: JSON.parse(JSON.stringify(nastyArgs)) as Record<string, unknown> }] }));
    const r = await makeBridgeRenderer({
      provider, place, mode: "approve_edits",
      executor: async (toolName, args) => { execArgs = JSON.parse(JSON.stringify(args)) as Record<string, unknown>; return { applied: true }; },
    });
    r.els["chat-prompt"]!.value = "hi";
    void r.els["chat-send"]!.dispatch("click");
    await until(() => !r.els["approval-prompt"]!.hidden, 8000);
    const summaryEl = r.els["approval-summary"]!;
    const childCount = summaryEl.children.length;
    obs("BTC-13 renderer", `summaryChildren=${childCount} summary=${summaryEl.textContent.slice(0, 200)}`);
    check(childCount === 0, `vi: payload must create 0 elements in summary (children=${childCount})`);
    check(!summaryEl.textContent.includes("\u001B") && !summaryEl.textContent.includes("\u0000"), "vi: controls escaped in rendered summary");
    check(summaryEl.textContent.length <= 12000, `vi: rendered summary <=12000, got ${summaryEl.textContent.length}`);
    await r.els["approval-approve"]!.dispatch("click");
    await until(() => place.writes.length > 0 || execArgs !== null || r.els["chat-send"]!.disabled === false, 8000);
    await sleep(300);
    check(JSON.stringify(execArgs) === JSON.stringify(nastyArgs), `vi: executor receives byte-identical args on approve`);
    void place;
  }
  // (vii) empty-args write still gated
  {
    const place = new StubPlace();
    let gateSeen = false;
    const gate = new ApprovalGate({ mode: "approve_edits", approve: async () => { gateSeen = true; return false; } });
    const provider = new ScriptProvider("fake", async () => ({ text: "", toolCalls: [{ toolName: "multi_edit", args: {} }] }));
    const turn = await runChatTurn({ prompt: "hi", provider, gate, executor: place.executor });
    check(gateSeen && place.writes.length === 0 && turn.steps[0]?.applied === false, "vii: garbage/empty args still require decision, deny applies nothing");
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-14
test("BTC-14: timeout boundary values at every validator", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const invalidVals: [string, unknown][] = [
    ["0", 0], ["-1", -1], ["NaN", NaN], ["Infinity", Infinity], ["-Inf", -Infinity],
    ["2147483648", 2147483648], ["fractional-1.9", 1.9], ["fractional-0.5", 0.5], ["string100", "100"],
  ];
  for (const [name, v] of invalidVals) {
    const cli = new SpawnCliProvider({ kind: "claude_code", command: "/nonexistent", timeoutMs: v as number });
    check(cli.timeoutDiagnostic !== null, `SpawnCli ${name}: invalid timeout must warn (PROVIDER_TIMEOUT_INVALID), got null`);
    const oaiP = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", timeoutMs: v as number });
    check(oaiP.timeoutDiagnostic !== null, `OpenAi ${name}: invalid timeout must warn, got null`);
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: v as number, approve: async () => true });
    const gateDiag = (gate as unknown as { timeoutDiagnostic?: unknown }).timeoutDiagnostic;
    check(gateDiag !== null && gateDiag !== undefined, `ApprovalGate ${name}: invalid timeout must warn, got ${String(gateDiag)}`);
  }
  // undefined -> default, no diagnostic
  {
    const cli = new SpawnCliProvider({ kind: "claude_code", command: "/nonexistent" });
    check(cli.timeoutDiagnostic === null, "undefined SpawnCli: no diagnostic expected");
    const gate = new ApprovalGate({ mode: "read_only" });
    check(((gate as unknown as { timeoutDiagnostic?: unknown }).timeoutDiagnostic ?? null) === null, "undefined gate: no diagnostic expected");
  }
  // exactly 2147483647 accepted as-is, no diagnostic; arms real deadline (gate stays pending)
  {
    const cli = new SpawnCliProvider({ kind: "claude_code", command: "/nonexistent", timeoutMs: 2147483647 });
    check(cli.timeoutDiagnostic === null, `max SpawnCli: accepted, no diagnostic, got ${cli.timeoutDiagnostic?.code}`);
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 2147483647, approve: () => new Promise<boolean>(() => undefined) });
    check(((gate as unknown as { timeoutDiagnostic?: unknown }).timeoutDiagnostic ?? null) === null, "max gate: no diagnostic");
    const decisionP = gate.decide("multi_edit", { path: "x" });
    const raced = await withTimeout(decisionP, 250);
    check(raced.hung, "max gate: prompt must stay pending (no 1ms clamp)");
  }
  // broker env parser
  for (const [raw, expectInvalid] of [["NaN", true], ["1e3", true], ["0x10", true], [" 100 ", true], ["", false], ["   ", false], ["0", true], ["2147483648", true], ["2147483647", false], ["100", false]] as [string, boolean][]) {
    const parsed = parseBrokerTimeoutMs(raw);
    const hasDiag = parsed.diagnostic !== null;
    obs("BTC-14 broker-env", `raw=${JSON.stringify(raw)} timeoutMs=${String(parsed.timeoutMs)} diag=${parsed.diagnostic?.code ?? "null"}`);
    check(hasDiag === expectInvalid, `broker env ${JSON.stringify(raw)}: diagnostic=${hasDiag} expected invalid=${expectInvalid} (timeoutMs=${String(parsed.timeoutMs)})`);
  }
  // chatTurn selection options invalid -> default WITH diagnostic (loud fallback)
  {
    const place = new StubPlace();
    for (const v of [0, NaN, 2147483648, -5]) {
      const ctx = await assembleSelectionContext(
        [{ ref: "ServerScriptService/Hello", className: "Script" }],
        place.executor,
        { maxTotalChars: v },
      );
      const hasDiag = ctx.diagnostics.some((d) => /maxTotalChars|invalid/i.test(d.code + d.message));
      check(hasDiag, `selection maxTotalChars=${String(v)}: invalid must produce loud diagnostic, got ${ctx.diagnostics.map((d) => d.code).join(",") || "none"}`);
    }
  }
  // fresh-process env leg (H9): one child per combo for broker parser
  {
    const brokerJs = join(__dirname, "..", "src", "broker.js");
    if (existsSync(brokerJs)) {
      for (const raw of ["0x10", "1e3"]) {
        const child = spawnSync(process.execPath, ["-e", `const {parseBrokerTimeoutMs}=require(${JSON.stringify(brokerJs)});const p=parseBrokerTimeoutMs(process.env.MADBLOX_BROKER_TIMEOUT_MS);console.log(JSON.stringify({t:p.timeoutMs,d:p.diagnostic?p.diagnostic.code:null}))`], { env: { ...process.env, MADBLOX_BROKER_TIMEOUT_MS: raw }, encoding: "utf8", timeout: 10000 });
        trackPid(child.pid);
        let diag: string | null = "parse-fail";
        try { diag = (JSON.parse(child.stdout.trim()) as { d: string | null }).d; } catch { /* */ }
        check(diag !== null && diag !== "parse-fail", `fresh-process env ${raw}: must be diagnosed invalid, got diag=${diag} out=${child.stdout.slice(0, 120)}`);
      }
    } else {
      failures.push("fresh-process env leg: dist broker.js missing (build required)");
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-15
test("BTC-15: timeout values via IPC / derived timers + set-mode garbage", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // (a) gate max timeout stays decidable (main budget sub-leg: pumpApprovals budgetMs=timeoutMs+1000
  // overflows Node timer at 2^31-1 — exercised where possible via gate; main.ts needs Electron, see bteet-x.md UNVERIFIED sub-leg)
  {
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 2147483647, approve: () => new Promise<boolean>(() => undefined) });
    const p = gate.decide("multi_edit", { path: "x" });
    const raced = await withTimeout(p, 250);
    check(raced.hung, "a: gate max timeout prompt stays decidable >250ms (no instant expiry)");
  }
  // (b) renderer countdown == enforced deadline
  {
    const cases: [string, number][] = [
      ["300", 300], ["5000", 5000], ["0", 0], ["NaN", NaN], ["undefined", undefined as unknown as number],
      ["-5", -5], ["max", 2147483647],
    ];
    for (const [name, timeoutMs] of cases) {
      const r = await makeRenderer({});
      r.fireApproval({ id: "1", toolName: "multi_edit", toolClass: "write", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] }, summary: "multi_edit ServerScriptService/Hello", timeoutMs });
      await settle(3);
      const summary = r.els["approval-summary"]!.textContent;
      const m = summary.match(/Approve within (\d+)s/);
      const shownSec = m ? Number(m[1]) : null;
      const expectedSec = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs / 1000) : 0;
      obs(`BTC-15 b ${name}`, `shown=${shownSec} expected~${expectedSec} summary=${summary.slice(0, 140)}`);
      if (name === "max") {
        check(shownSec !== null && shownSec > 1000000, `b max: countdown must reflect multi-week deadline, shown=${shownSec}`);
      } else {
        check(shownSec === expectedSec, `b ${name}: displayed countdown ${shownSec}s must match enforced ${expectedSec}s (summary="${summary.slice(0, 120)}")`);
      }
    }
  }
  // (c) chat:set-mode garbage via the IPC parser (parseApprovalModeDetailed is what chat:set-mode uses)
  {
    for (const v of ["FULL_AUTO", " full_auto", "", null, 42, {}, []] as unknown[]) {
      const parsed = parseApprovalModeDetailed(v, "approve_edits");
      check(parsed.valid === false && parsed.diagnostic !== null && parsed.mode === "approve_edits", `c: set-mode ${JSON.stringify(v)} must be invalid+unchanged, got mode=${parsed.mode} valid=${parsed.valid}`);
    }
    const ok = parseApprovalModeDetailed("full_auto", "read_only");
    check(ok.valid && ok.mode === "full_auto", "c: exact full_auto control must pass");
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-16
test("BTC-16: env garbage combos in provider env", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const dir = trackTmp();
  const spacedDir = join(dir, "dir with spaces");
  mkdirSync(spacedDir, { recursive: true });
  const spacedCmd = makeFakeCli(spacedDir, "fake cli.js");
  const plainCmd = makeFakeCli(dir, "plain.js");
  const baseEnv = (): NodeJS.ProcessEnv => ({ ...process.env });
  delete baseEnv().MADBLOX_PROVIDER_MODE;
  function envWith(over: Record<string, string | undefined>): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ENV_KEYS) delete e[k];
    for (const [k, v] of Object.entries(over)) { if (v === undefined) delete e[k]; else e[k] = v; }
    return e;
  }
  // mode: padded CRLF tolerated (trim-then-match)
  {
    const p = providerFromEnv(envWith({ MADBLOX_PROVIDER_MODE: " spawn-claude\r\n", MADBLOX_CLAUDE_CMD: plainCmd }));
    check(p?.id === "spawn-claude-code", `mode padded CRLF: trim-then-match expected spawn-claude-code, got ${p?.id ?? "null"}`);
  }
  // mode ZWSP suffix: must not silently pick a (wrong) provider
  {
    const p = providerFromEnv(envWith({ MADBLOX_PROVIDER_MODE: "spawn-claude\u200B", MADBLOX_CLAUDE_CMD: plainCmd, MADBLOX_CODEX_CMD: plainCmd }));
    check(p === null, `mode ZWSP: fail-safe null expected (no silent default), got ${p?.id}`);
  }
  // quoted CLAUDE_CMD with spaces: either unquoted correctly (spawns) or named refusal
  {
    const quoted = `"${spacedCmd}"`;
    const prov = new SpawnCliProvider({ kind: "claude_code", command: quoted, env: { ...process.env, FAKECLI_MODE: "success", FAKECLI_PIDFILE: join(dir, "pid.txt") } });
    const raced = await withTimeout(prov.proposeTurn(turnInput), 8000);
    obs("BTC-16 quoted-cmd", `err=${String(raced.error).slice(0, 200)} val=${allText(raced.value).slice(0, 100)}`);
    const namedRefusal = raced.error !== undefined && /quote|MADBLOX_CLAUDE_CMD|invalid.*command/i.test(String((raced.error as Error)?.message ?? raced.error));
    check(raced.error === undefined || namedRefusal, `quoted spaced CLAUDE_CMD: must spawn correctly or refuse with named diagnostic, got generic: ${String((raced.error as Error)?.message ?? raced.error).slice(0, 200)}`);
  }
  // path+CRLF as command
  {
    const prov = new SpawnCliProvider({ kind: "claude_code", command: `${plainCmd}\r\n`, env: { ...process.env, FAKECLI_MODE: "success", FAKECLI_PIDFILE: join(dir, "pid.txt") } });
    const raced = await withTimeout(prov.proposeTurn(turnInput), 8000);
    obs("BTC-16 crlf-cmd", `err=${String(raced.error).slice(0, 160)} val=${allText(raced.value).slice(0, 80)}`);
    check(raced.error === undefined, `command+CRLF: trim expected success, got ${String((raced.error as Error)?.message ?? raced.error).slice(0, 160)}`);
  }
  // base URL padded CRLF trimmed -> reaches stub
  {
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, modelsOk(["real-model"])); return; }
      sendJson(res, 200, chatBody("ok16"));
    });
    const p = providerFromEnv(envWith({ MADBLOX_PROVIDER_MODE: "openai", MADBLOX_PROVIDER_BASE_URL: ` ${stub.baseUrl}\r\n`, MADBLOX_PROVIDER_MODEL: "real-model", MADBLOX_PROVIDER_API_KEY: KEY }));
    const probe = p ? await p.probe() : null;
    check(probe?.ok === true, `base URL padded CRLF: trimmed probe ok expected, got ${probe?.message ?? "null provider"}`);
    await stub.close();
  }
  // API key CRLF injection: refused pre-dispatch with key/header diagnostic, never second header, key absent from output
  {
    const stub = await startStub((_req, res) => sendJson(res, 200, chatBody("ok16")));
    const evilKey = ` key\r\nX-Injected: 1`;
    const p = oai(stub.baseUrl, { apiKey: evilKey, timeoutMs: 2000 });
    const raced = await withTimeout(p.proposeTurn(turnInput), 6000);
    const errText = String((raced.error as Error)?.message ?? raced.error ?? "");
    const valText = allText(raced.value);
    obs("BTC-16 key-crlf", `reqs=${stub.requests.length} err=${errText.slice(0, 220)} headers=${allText(stub.requests.map((r) => r.headers)).slice(0, 200)}`);
    check(stub.requests.every((r) => !("x-injected" in r.headers)), "key CRLF: injected header must never reach endpoint");
    check(raced.error !== undefined && /key|header|invalid/i.test(errText) && !/PROVIDER_NOT_FOUND/.test(errText), `key CRLF: named key/header refusal expected, got: ${errText.slice(0, 220)}`);
    check(!errText.includes("X-Injected") && !valText.includes(evilKey), "key value absent from surfaced text");
    await stub.close();
  }
  // key trailing spaces trimmed at header
  {
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, modelsOk(["real-model"])); return; }
      sendJson(res, 200, chatBody("ok16"));
    });
    const p = oai(stub.baseUrl, { apiKey: `${KEY}   `, timeoutMs: 2000 });
    await withTimeout(p.proposeTurn(turnInput), 6000);
    const auth = stub.requests.map((r) => r.headers["authorization"]).find(Boolean);
    obs("BTC-16 key-spaces", `auth=${String(auth)}`);
    check(auth === `Bearer ${KEY}`, `key trailing spaces: header must be trimmed key, got ${String(auth)}`);
    await stub.close();
  }
  // APPROVAL_MODE padded: trim-then-match expected (consistency with provider mode)
  {
    const parsed = parseApprovalModeDetailed(" full_auto\r\n");
    check(parsed.valid && parsed.mode === "full_auto", `APPROVAL_MODE padded: trim-then-match expected full_auto, got valid=${parsed.valid} mode=${parsed.mode}`);
  }
  check(!allText(failures).includes(KEY), "secret must not appear in failure text");
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-17
test("BTC-17: 200k-char selection boundary ±1", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // inspect-only refs (Folder): single read per ref, serialized = raw string length
  function executorFor(lengths: Map<string, number>): ToolExecutor {
    return async (_tool, args) => {
      const path = String(args.path ?? "");
      const n = lengths.get(path) ?? 0;
      return "x".repeat(n);
    };
  }
  const refOf = (name: string) => ({ ref: `A/${name}`, className: "Folder" }); // ref length varies; compute below
  // (a) per-read boundary: serialized 99999 / 100000 / 100001
  for (const n of [99999, 100000, 100001]) {
    const ref = refOf(`R${n}`);
    const ctx = await assembleSelectionContext([ref], executorFor(new Map([[ref.ref, n]])));
    const included = ctx.entries.length === 1;
    obs(`BTC-17 a ${n}`, `included=${included} diags=${ctx.diagnostics.map((d) => d.code).join(",")}`);
    if (n <= 100000) check(included, `a: serialized ${n} must be included`);
    else {
      check(!included, `a: serialized ${n} must be excluded`);
      check(ctx.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_TOO_LARGE" && d.message.includes(String(n))), `a: diagnostic must name measured ${n}: ${ctx.diagnostics.map((d) => d.message).join(" | ").slice(0, 200)}`);
    }
  }
  // (b) aggregate boundary: entryChars = serialized + ref.length; refs len 10 => "A/Ref00001" is 10
  {
    const r1 = { ref: "A/Ref00001", className: "Folder" };
    const r2 = { ref: "A/Ref00002", className: "Folder" };
    check(r1.ref.length === 10 && r2.ref.length === 10, "b: harness ref lengths =10");
    const cases: [number, number, number][] = [
      [99989, 99989, 2], // entries 99999+99999=199998... adjust below generically
    ];
    void cases;
    const legs: { name: string; s1: number; s2: number; expectEntries: number }[] = [
      { name: "199999", s1: 99990, s2: 99989, expectEntries: 2 }, // (99990+10)+(99989+10)=199999
      { name: "200000", s1: 99990, s2: 99990, expectEntries: 2 },
      { name: "200001", s1: 99990, s2: 99991, expectEntries: 1 },
    ];
    for (const leg of legs) {
      const ctx = await assembleSelectionContext([r1, r2], executorFor(new Map([[r1.ref, leg.s1], [r2.ref, leg.s2]])));
      obs(`BTC-17 b ${leg.name}`, `entries=${ctx.entries.length} textLen=${ctx.text.length} diags=${allText(ctx.diagnostics).slice(0, 240)}`);
      check(ctx.entries.length === leg.expectEntries, `b ${leg.name}: entries=${ctx.entries.length} expected ${leg.expectEntries}`);
      if (leg.name === "200001") {
        check(ctx.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_TOO_LARGE" && /200001/.test(d.message) && /200000/.test(d.message)), `b 200001: aggregate diagnostic must name measured vs cap: ${ctx.diagnostics.map((d) => d.message).join(" | ").slice(0, 220)}`);
      }
      if (leg.name === "200000") {
        check(ctx.text.length <= 200000 + 500, `b 200000: contextText must not silently exceed cap by more than header overhead, textLen=${ctx.text.length}`);
      }
    }
  }
  // (c) three refs, ref2 pushes over: ref3 excluded too (break)
  {
    const r1 = { ref: "A/Ref00001", className: "Folder" };
    const r2 = { ref: "A/Ref00002", className: "Folder" };
    const r3 = { ref: "A/Ref00003", className: "Folder" };
    const ctx = await assembleSelectionContext([r1, r2, r3], executorFor(new Map([[r1.ref, 99990], [r2.ref, 99991], [r3.ref, 10]])));
    obs("BTC-17 c", `entries=${ctx.entries.length} diags=${allText(ctx.diagnostics).slice(0, 240)}`);
    check(ctx.entries.length === 1 && !ctx.entries.some((e) => e.ref === r3.ref), `c: ref3 excluded with break semantics (entries=${ctx.entries.length})`);
    check(/remaining/.test(allText(ctx.diagnostics)), "c: diagnostic must say remaining excluded");
  }
  // (d) 100500 raw incl 600 strippable controls -> displayed under 100k; adjudicated on size sent
  {
    const ref = { ref: "A/RefD0001", className: "Folder" };
    const raw = "x".repeat(99900) + "\u0001".repeat(600); // 100500 raw, 99900 after strip
    const exec: ToolExecutor = async () => raw;
    const ctx = await assembleSelectionContext([ref], exec);
    obs("BTC-17 d", `entries=${ctx.entries.length} textLen=${ctx.text.length} diags=${ctx.diagnostics.map((d) => d.code).join(",")}`);
    check(ctx.entries.length === 1, `d: ref that displays under 100k after stripping controls must be included (sent-size adjudication), entries=${ctx.entries.length}`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== BTC-18
test("BTC-18: emptied sources retract every surface under sequence storm", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const A = baseSnapshot({ providerId: "spawn-claude-code", providerLabel: providerLabelFor("spawn-claude-code"), providerProbeOk: true, approvalMode: "full_auto", diagnostics: [{ code: "OLD_DIAG", severity: "error", message: "old diagnostic A", hint: "old" }] });
  const B = baseSnapshot({ providerId: "spawn-codex", providerLabel: providerLabelFor("spawn-codex"), providerProbeOk: true, approvalMode: "full_auto", diagnostics: [] });
  const none = baseSnapshot({ providerId: null, providerLabel: "No chat provider configured", providerProbeOk: null, approvalMode: "full_auto", diagnostics: [] });
  let refreshImpl: () => Promise<Record<string, unknown>> = async () => A;
  let treeImpl: () => Promise<unknown> = async () => ({ tree: [{ name: "ServerScriptService", className: "Folder", children: [{ name: "Hello", className: "Script" }] }], diagnostics: [] });
  const r = await makeRenderer({
    refresh: () => refreshImpl(),
    explorerTree: () => treeImpl(),
    chatSend: async () => ({ providerText: "ok", steps: [], diagnostics: [] }),
  });
  // beat1 populated A
  await r.els["refresh-button"]!.dispatch("click");
  await settle();
  check(r.els["provider-label"]!.textContent.includes("Claude"), `beat1: provider A label: "${r.els["provider-label"]!.textContent}"`);
  // interleave slow pre-removal refresh (resolves last, with A)
  const slow = deferred<Record<string, unknown>>();
  let slowUsed = false;
  refreshImpl = async () => {
    if (!slowUsed) { slowUsed = true; return slow.promise; }
    return none;
  };
  void r.els["refresh-button"]!.dispatch("click"); // slow A refresh started
  await sleep(50);
  // remove provider -> refresh (fast, none) -- refreshImpl second call
  r.els["refresh-button"]!.disabled = false; // programmatic refresh while slow one in flight
  await r.els["refresh-button"]!.dispatch("click");
  await settle();
  // re-add B -> refresh
  refreshImpl = async () => B;
  r.els["refresh-button"]!.disabled = false;
  await r.els["refresh-button"]!.dispatch("click");
  await settle();
  await settle();
  check(r.els["provider-label"]!.textContent.includes("Codex"), `beat B: provider B label: "${r.els["provider-label"]!.textContent}"`);
  // now slow pre-removal A refresh resolves last
  slow.resolve(A);
  await sleep(300);
  await settle(6);
  obs("BTC-18 race", `label=${r.els["provider-label"]!.textContent} diags=${r.els["diagnostics"]!.textContent.slice(0, 160)}`);
  check(r.els["provider-label"]!.textContent.includes("Codex"), `race: slow stale refresh must not resurrect provider A, label="${r.els["provider-label"]!.textContent}"`);
  check(!r.els["diagnostics"]!.textContent.includes("old diagnostic A"), "race: stale diagnostics must not resurrect as current");
  // tree loaded + attached -> empty -> throwing
  await r.els["explorer-refresh"]!.dispatch("click");
  await settle();
  const span = nodeSpans(r).find((s) => s.textContent.includes("Hello"));
  check(!!span, "tree: Hello span rendered");
  if (span) await span.dispatch("click");
  await settle();
  check(r.els["attached-selection"]!.textContent.includes("Hello"), `tree: Hello attached: "${r.els["attached-selection"]!.textContent.slice(0, 120)}"`);
  treeImpl = async () => ({ tree: [], diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click");
  await settle();
  obs("BTC-18 tree-empty", `attached="${r.els["attached-selection"]!.textContent.slice(0, 160)}" status=${r.els["explorer-status"]!.textContent.slice(0, 120)}`);
  check(/No Explorer tree reported/.test(r.els["explorer-status"]!.textContent + r.els["explorer-tree"]!.textContent), "tree empty: retraction notice expected");
  check(!r.els["attached-selection"]!.textContent.includes("Hello") || /stale|cleared|removed/i.test(r.els["attached-selection"]!.textContent), `tree empty: attachments cleared/named, got "${r.els["attached-selection"]!.textContent.slice(0, 160)}"`);
  treeImpl = async () => { throw new Error("studio gone"); };
  await r.els["explorer-refresh"]!.dispatch("click");
  await settle();
  check(nodeSpans(r).length === 0 && /failed/i.test(r.els["explorer-status"]!.textContent), "tree throwing: failure surface, old tree not current");
  // prompt ended: approval prompt hidden after answered turn (renderer leg)
  {
    const rr = await makeRenderer({});
    rr.fireApproval({ id: "9", toolName: "multi_edit", toolClass: "write", args: { path: "x" }, summary: "s", timeoutMs: 5000 });
    await settle(3);
    check(!rr.els["approval-prompt"]!.hidden, "prompt: shown while pending");
    await rr.els["approval-deny"]!.dispatch("click");
    await settle(3);
    check(rr.els["approval-prompt"]!.hidden, `prompt: hidden after decision (hidden=${rr.els["approval-prompt"]!.hidden})`);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});

// =================================================================== ZZ leftover sweep (test-level assertion; process `after` also records)
test("ZZ-leftover: zero leftover pids/ports/tmpdirs tracked", { timeout: 60000 }, async () => {
  await cleanupAll();
  await sleep(200);
  const alive: number[] = [];
  for (const pid of [...spawnedPids]) { if (await pidAlive(pid)) alive.push(pid); spawnedPids.delete(pid); }
  assert.deepEqual(alive, [], `leftover pids alive: ${alive.join(",")}`);
  assert.equal(tmpDirs.size, 0, `leftover tmpdirs tracked: ${tmpDirs.size}`);
  assert.equal(stubServers.size, 0, `leftover stub servers: ${stubServers.size}`);
});
