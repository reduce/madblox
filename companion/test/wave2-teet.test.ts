import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import * as vm from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { StudioMcpBroker } from "../src/broker";
import { runChatTurn, summarizeDiff, type ChatTurnResult, type ToolExecutor } from "../src/chatTurn";
import { startBrokerHttpServer } from "../src/httpServer";
import {
  FakeProvider,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  openAiCompatibleFromEnv,
  providerFromEnv,
  providerLabelFor,
  providerNotConfiguredDiagnostic,
  type AgentProvider,
  type CliRunner,
  type FetchLike,
} from "../src/providers";

/**
 * Wave 2 TEET (issue #3): headless execution of .wave/teet-tc.md
 * BE-01..25, FE-01..27, INT-01..19. Harnesses: fake-CLI scripts
 * (CLI-child), HTTP stub servers on ephemeral ports, fake-DOM renderer
 * (app.js under a DOM stub with scripted window.madbloxBroker), and a
 * stub-broker bridge (real runChatTurn + ApprovalGate + StubPlace).
 * Marked LIVE/GUI/HARNESS legs are test.skip(...) with reasons and are
 * never pass-claimed. Cleanup per teet-tc.md:27-53 runs in afterEach:
 * recorded pids SIGTERM->SIGKILL+reap, stub servers closed + port-free
 * check, tmpdirs removed, env mutations restored; final ZZ test sweeps.
 */

const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");
const INDEX_HTML = join(__dirname, "..", "..", "renderer", "index.html");
// Real wall-clock timers are deliberate here: provider/gate timeouts, SIGKILL escalation and slow-drip aborts exercise the platform clock; polling waits on observable conditions (until/pidAlive), not fixed guessed delays.
const STUB_SERVER = join(__dirname, "stubMcp.js");
const KEY = "sk-TEET-SECRET-do-not-leak";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(n = 4): Promise<void> { for (let i = 0; n > i; i += 1) await sleep(0); }
async function until(fn: () => boolean, ms = 5000): Promise<boolean> {
  const t0 = Date.now();
  while (ms > Date.now() - t0) { if (fn()) return true; await sleep(10); }
  return fn();
}

// ---------------------------------------------------------------- cleanup
const ENV_KEYS = ["MADBLOX_PROVIDER_MODE", "MADBLOX_PROVIDER_BASE_URL", "MADBLOX_PROVIDER_API_KEY", "MADBLOX_PROVIDER_MODEL", "MADBLOX_CLAUDE_CMD", "MADBLOX_CODEX_CMD", "FAKECLI_MODE", "FAKECLI_PIDFILE"];
const originalEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) originalEnv[k] = process.env[k];
function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    const v = originalEnv[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
const spawnedPids = new Set<number>();
const everPids = new Set<number>();
const tmpDirs = new Set<string>();
const everTmpDirs = new Set<string>();
const stubServers = new Set<{ server: Server; port: number }>();
const closedPorts = new Set<number>();
const liveTimers = new Set<NodeJS.Timeout>();
function trackTimer(t: NodeJS.Timeout): NodeJS.Timeout { liveTimers.add(t); return t; }
function trackTmp(): string { const d = mkdtempSync(join(tmpdir(), "w2teet-")); tmpDirs.add(d); everTmpDirs.add(d); return d; }
function trackPid(pid: number): void { if (Number.isInteger(pid) && pid > 0) { spawnedPids.add(pid); everPids.add(pid); } }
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
    const done = (v: boolean) => { try { s.destroy(); } catch { /* */ } resolve(v); };
    s.once("connect", () => done(false));
    s.once("error", () => done(true));
    setTimeout(() => done(true), 500).unref?.();
  });
}
async function closeStubServer(entry: { server: Server; port: number }): Promise<void> {
  const srv = entry.server as Server & { closeAllConnections?: () => void };
  try { srv.closeAllConnections?.(); } catch { /* */ }
  await new Promise<void>((resolve) => { try { srv.close(() => resolve()); } catch { resolve(); } });
  stubServers.delete(entry);
  closedPorts.add(entry.port);
}
async function cleanupAll(): Promise<void> {
  restoreEnv();
  for (const t of [...liveTimers]) { clearTimeout(t); liveTimers.delete(t); }
  for (const pid of [...spawnedPids]) { await killAndReap(pid); spawnedPids.delete(pid); }
  for (const entry of [...stubServers]) await closeStubServer(entry);
  for (const d of [...tmpDirs]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* */ } tmpDirs.delete(d); }
}
afterEach(async () => { await cleanupAll(); });
function readPidFile(path: string): number | null {
  try { const n = Number(readFileSync(path, "utf8").trim()); if (Number.isInteger(n) && n > 0) { trackPid(n); return n; } } catch { /* */ }
  return null;
}

// --------------------------------------------------------------- fake CLI
const FAKE_CLI = [
  "#!/usr/bin/env node",
  "const fs=require('fs');const mode=process.env.FAKECLI_MODE||'success';",
  "const pidfile=process.env.FAKECLI_PIDFILE;",
  "if(pidfile){try{fs.writeFileSync(pidfile,String(process.pid));}catch{}}",
  "const argv=process.argv.slice(2);",
  "if(argv.includes('--version')){process.stdout.write('fake-cli 1.0\\n');process.exit(0);}",
  "if(argv.includes('auth')||argv.includes('login')){",
  " if(mode==='signedout'){process.stderr.write('Not logged in. 401: run login first (sign in to continue)\\n');process.exit(1);}",
  " process.stdout.write('signed in\\n');process.exit(0);}",
  "let stdin='';process.stdin.on('data',c=>{stdin+=c;});",
  "process.stdin.on('end',()=>{",
  " const partial=JSON.stringify({text:'partial reply',toolCalls:[{toolName:'multi_edit',args:{path:'ServerScriptService/Hello',edits:[{oldText:'a',newText:'PARTIAL'}]}}]});",
  " switch(mode){",
  "  case 'success': process.stdout.write(JSON.stringify({text:'fake reply',toolCalls:[{toolName:'script_read',args:{path:'ServerScriptService/Hello'}}]})+'\\n'); break;",
  "  case 'nonzero': process.stderr.write('boom42 failure\\n'); process.exit(3);",
  "  case 'malformed': process.stdout.write('not json at all\\nsecond garbage line\\n'); break;",
  "  case 'signedout': process.stderr.write('Not logged in. 401 authentication required\\n'); process.exit(1);",
  "  case 'selfterm': try{fs.writeSync(1,partial);}catch{} process.kill(process.pid,'SIGTERM'); setInterval(()=>{},1000); break;",
  "  case 'hang': try{fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  case 'ignoresigterm': process.on('SIGTERM',()=>{}); try{fs.writeSync(1,partial);}catch{} setInterval(()=>{},1000); break;",
  "  case 'stderrflood': try{fs.writeSync(2,'E'.repeat(200000));fs.writeSync(1,partial);}catch{} process.exit(3);",
  "  default: process.stderr.write('unknown mode'); process.exit(9);",
  " }});",
].join("\n");
function makeFakeCli(dir: string): string {
  const p = join(dir, "fakecli.js");
  writeFileSync(p, FAKE_CLI);
  chmodSync(p, 0o755);
  return p;
}
function cliProvider(command: string, dir: string, mode: string, opts: { timeoutMs?: number; kind?: "claude_code" | "codex" } = {}): SpawnCliProvider {
  return new SpawnCliProvider({
    kind: opts.kind ?? "claude_code",
    command,
    env: { ...process.env, FAKECLI_MODE: mode, FAKECLI_PIDFILE: join(dir, "pid.txt") },
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
}

// -------------------------------------------------------------- HTTP stub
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
  return { server, port, baseUrl: `http://127.0.0.1:${port}/v1`, requests, close: async () => { if (stubServers.has(entry)) await closeStubServer(entry); } };
}
function sendJson(res: ServerResponse, status: number, obj: unknown, headers: Record<string, string> = {}): void {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}
function chatOk(text: string, toolCalls: { name: string; arguments: unknown }[] = []): unknown {
  return { choices: [{ message: { content: text, tool_calls: toolCalls.map((t) => ({ function: { name: t.name, arguments: typeof t.arguments === "string" ? t.arguments : JSON.stringify(t.arguments) } })) }, finish_reason: "stop" }] };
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
/** Stub answering /models (GET+POST) with a model list, delegating chat. */
function modelsPlusChat(models: string[], chat: (res: ServerResponse, body: string, n: number) => void): StubHandler {
  return (req, res, body, reqs) => {
    const url = req.url ?? "";
    if (url.startsWith("/v1/models")) { sendJson(res, 200, { data: models.map((id) => ({ id })) }); return; }
    if (url.startsWith("/v1/chat/completions")) { const n = reqs.filter((r) => r.url.startsWith("/v1/chat/completions")).length; chat(res, body, n); return; }
    sendJson(res, 404, { error: "no route" });
  };
}
const noExec = async (): Promise<never> => { throw new Error("executor must not be called"); };

// --------------------------------------------------------------- stub place
interface PlaceNode { className: string; text: string }
class StubPlace {
  nodes = new Map<string, PlaceNode>();
  writes: { toolName: string; args: Record<string, unknown> }[] = [];
  reads: { toolName: string; args: Record<string, unknown> }[] = [];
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
    const path = typeof args.path === "string" ? args.path : "";
    if (toolName === "inspect_instance") {
      this.reads.push({ toolName, args });
      const n = this.nodes.get(path);
      if (!n) throw new Error(`instance not found: ${path}`);
      return { path, className: n.className, Name: path.split("/").pop() };
    }
    if (toolName === "script_read") {
      this.reads.push({ toolName, args });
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
function codes(diags: { code: string }[]): string[] { return diags.map((d) => d.code); }
function allText(v: unknown): string { return JSON.stringify(v ?? null); }

// =================================================================== BE
test("BE-01: providerFromEnv modes + switch probe ok with named id, no key text", { timeout: 30000 }, async () => {
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const stub = await startStub(modelsPlusChat(["real-model"], (_res) => sendJson(_res, 200, chatOk("hi"))));
  const cases: { mode: string; env: NodeJS.ProcessEnv; id: string }[] = [
    { mode: "spawn-claude", env: { MADBLOX_PROVIDER_MODE: "spawn-claude", MADBLOX_CLAUDE_CMD: cmd }, id: "spawn-claude-code" },
    { mode: "spawn-codex", env: { MADBLOX_PROVIDER_MODE: "spawn-codex", MADBLOX_CODEX_CMD: cmd }, id: "spawn-codex" },
    { mode: "openai", env: { MADBLOX_PROVIDER_MODE: "openai", MADBLOX_PROVIDER_BASE_URL: stub.baseUrl, MADBLOX_PROVIDER_MODEL: "real-model", MADBLOX_PROVIDER_API_KEY: KEY }, id: "openai-compatible" },
  ];
  for (const c of cases) {
    const p = providerFromEnv({ ...process.env, ...c.env });
    assert.ok(p, c.mode);
    assert.equal(p.id, c.id);
    const probe = await p.probe();
    assert.equal(probe.ok, true, `${c.mode}: ${allText(probe)}`);
    assert.ok(!allText(probe).includes(KEY), "key leaked in probe");
  }
  const again = providerFromEnv({ ...process.env, ...cases[2]!.env });
  assert.equal(again?.id, "openai-compatible");
  const switched = providerFromEnv({ ...process.env, MADBLOX_PROVIDER_MODE: "spawn-codex", MADBLOX_CODEX_CMD: cmd });
  assert.equal(switched?.id, "spawn-codex");
  assert.equal((await switched!.probe()).ok, true);
});

test("BE-02: injected CLI turns per mode + HTTP stub turn; key only as Authorization header", { timeout: 30000 }, async () => {
  const seenAuth: (string | undefined)[] = [];
  const stub = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, 200, chatOk("stub reply", [{ name: "script_read", arguments: { path: "x" } }] ))));
  const runner: CliRunner = async (_cmd, args, _stdin) => {
    if (args.includes("--version")) return { exitCode: 0, stdout: "v1\n", stderr: "" };
    return { exitCode: 0, stdout: JSON.stringify({ text: `turn-${args.join(" ")}`, toolCalls: [{ toolName: "script_read", args: { path: "x" } }] }), stderr: "" };
  };
  const claude = new SpawnCliProvider({ kind: "claude_code", runner });
  const r1 = await claude.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
  assert.match(r1.text, /turn-/);
  assert.equal(claude.id, "spawn-claude-code");
  assert.equal(r1.toolCalls[0]?.toolName, "script_read");
  const codex = new SpawnCliProvider({ kind: "codex", runner });
  const r2 = await codex.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
  assert.equal(codex.id, "spawn-codex");
  assert.equal(r2.toolCalls[0]?.toolName, "script_read");
  const p = oai(stub.baseUrl);
  const r3 = await p.proposeTurn({ prompt: "hello", contextText: "", selectionRefs: [], availableTools: ["script_read"] });
  assert.equal(r3.text, "stub reply");
  for (const req of stub.requests) seenAuth.push(typeof req.headers.authorization === "string" ? req.headers.authorization : undefined);
  assert.ok(seenAuth.some((a) => a === `Bearer ${KEY}`), "key must reach stub as Authorization header");
  assert.ok(!allText([r1, r2, r3]).includes(KEY), "key leaked in returned text");
  const chatBodies = stub.requests.filter((r) => r.url.startsWith("/v1/chat/completions")).map((r) => JSON.parse(r.body) as { model: string });
  assert.equal(chatBodies[0]?.model, "real-model");
});

test("BE-03: LIVE real Claude turn", { skip: "LIVE-UNVERIFIED: no real signed-in claude CLI in this environment (missing prerequisite: signed-in `claude` + real companion); stub legs BE-02 do not flip this" }, async () => {});
test("BE-04: LIVE real Codex turn", { skip: "LIVE-UNVERIFIED: no real signed-in codex CLI in this environment (missing prerequisite: signed-in `codex`); stub legs BE-02 do not flip this" }, async () => {});

test("BE-05: unset/unknown mode => PROVIDER_NOT_CONFIGURED with all three remedies, executor/provider calls 0", { timeout: 30000 }, async () => {
  for (const mode of [undefined, "", "bogus-mode"]) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (mode === undefined) delete env.MADBLOX_PROVIDER_MODE; else env.MADBLOX_PROVIDER_MODE = mode;
    assert.equal(providerFromEnv(env), null, String(mode));
  }
  const d = providerNotConfiguredDiagnostic();
  assert.equal(d.code, "PROVIDER_NOT_CONFIGURED");
  assert.match(d.message, /No chat provider configured/);
  assert.match(d.hint, /sign in to Claude Code/i);
  assert.match(d.hint, /sign in to Codex/i);
  assert.match(d.hint, /MADBLOX_PROVIDER_MODE=openai/);
  assert.match(d.hint, /MADBLOX_PROVIDER_BASE_URL/);
  let executorCalls = 0;
  const provider = providerFromEnv({ ...process.env, MADBLOX_PROVIDER_MODE: "" });
  const result = provider === null ? { diagnostics: [d] } : await runChatTurn({ prompt: "p", provider, gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { executorCalls += 1; return "x"; } });
  assert.equal(executorCalls, 0);
  assert.equal(result.diagnostics[0]?.code, "PROVIDER_NOT_CONFIGURED");
});

test("BE-06: CLI taxonomy: missing / nonzero+stderr / hang-timeout / invalid timeoutMs / present --version ok", { timeout: 60000 }, async () => {
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const okP = cliProvider(cmd, dir, "success");
  const okProbe = await okP.probe();
  assert.equal(okProbe.ok, true, allText(okProbe));
  assert.match(okProbe.version ?? "", /fake-cli/);
  readPidFile(join(dir, "pid.txt"));
  const missing = new SpawnCliProvider({ kind: "claude_code", command: join(dir, "no-such-binary-xyz") });
  const mp = await missing.probe();
  assert.equal(mp.ok, false);
  assert.equal(mp.diagnostic?.code, "PROVIDER_NOT_FOUND", allText(mp));
  const nz: CliRunner = async (_c, args) => args.includes("--version") ? { exitCode: 0, stdout: "v\n", stderr: "" } : { exitCode: 3, stdout: "", stderr: "boom42 failure detail" };
  const nzP = new SpawnCliProvider({ kind: "claude_code", runner: nz });
  let nzExec = 0;
  const nzTurn = await runChatTurn({ prompt: "p", provider: nzP, gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { nzExec += 1; return "x"; } });
  assert.equal(nzExec, 0);
  const nzDiag = nzTurn.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
  assert.ok(nzDiag, allText(nzTurn.diagnostics));
  assert.match(nzDiag.message, /boom42/);
  assert.match(nzDiag.message, /exited 3/);
  const hangP = cliProvider(cmd, dir, "hang", { timeoutMs: 400 });
  const t0 = Date.now();
  let hangExec = 0;
  const hangTurn = await runChatTurn({ prompt: "p", provider: hangP, gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { hangExec += 1; return "x"; } });
  const elapsed = Date.now() - t0;
  assert.ok(2500 > elapsed, `hang leg took ${elapsed}ms`);
  assert.equal(hangExec, 0);
  assert.ok(hangTurn.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED" && /timed out after 400ms/.test(d.message)), allText(hangTurn.diagnostics));
  const hangPid = readPidFile(join(dir, "pid.txt"));
  if (hangPid) assert.equal(await pidAlive(hangPid), false, "hang child not reaped");
  for (const bad of [0, -5, Number.NaN, 2 ** 31]) {
    const seen: number[] = [];
    const rec: CliRunner = async (_c, _a, _s, timeoutMs) => { seen.push(timeoutMs); return { exitCode: 0, stdout: JSON.stringify({ text: "ok", toolCalls: [] }), stderr: "" }; };
    const bp = new SpawnCliProvider({ kind: "codex", runner: rec, timeoutMs: bad });
    assert.ok(bp.timeoutDiagnostic, `timeoutMs=${bad} must be loud`);
    assert.equal(bp.timeoutDiagnostic?.code, "PROVIDER_TIMEOUT_INVALID");
    await bp.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
    assert.equal(seen[0], 120000, `timeoutMs=${bad} must fall back to 120000 default, saw ${seen[0]}`);
  }
});

test("BE-07: HTTP taxonomy i-vi: refused / models 500 / 401+500 / garbage+missing choices / model unset / never-responds", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (cond: boolean, msg: string) => { if (!cond) failures.push(msg); };
  {
    const tmp = await startStub((_req, res) => sendJson(res, 200, {}));
    const port = tmp.port;
    await tmp.close();
    check(await portFree(port), "setup: closed stub port should be free");
    const p = oai(`http://127.0.0.1:${port}/v1`, { timeoutMs: 2000 });
    const probe = await p.probe();
    check(!probe.ok && probe.diagnostic?.code === "PROVIDER_NOT_FOUND", `refused probe: ${allText(probe)}`);
    check(/127\.0\.0\.1/.test(probe.diagnostic?.message ?? "") && /MADBLOX_PROVIDER_BASE_URL|Start your local endpoint/.test((probe.diagnostic?.hint ?? "") + (probe.diagnostic?.message ?? "")), "refused must name base URL + fix hint");
  }
  {
    const stub = await startStub((_req, res) => sendJson(res, 500, { error: "boom" }));
    const probe = await oai(stub.baseUrl).probe();
    check(!probe.ok && probe.diagnostic?.code === "PROVIDER_PROBE_FAILED" && /500/.test(probe.diagnostic?.message ?? ""), `models 500: ${allText(probe)}`);
    await stub.close();
  }
  for (const status of [401, 500]) {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, status, { error: "x" })));
    let exec = 0;
    const turn = await runChatTurn({ prompt: "p", provider: oai(stub.baseUrl), gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { exec += 1; return "x"; } });
    check(exec === 0, `chat ${status}: executor ran`);
    check(turn.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED" && new RegExp(`HTTP ${status}`).test(d.message)), `chat ${status}: ${allText(turn.diagnostics)}`);
    await stub.close();
  }
  for (const [label, bodyText] of [["garbage", "this is not json"], ["no-choices", JSON.stringify({ hello: 1 })]] as const) {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(bodyText); }));
    let exec = 0;
    const turn = await runChatTurn({ prompt: "p", provider: oai(stub.baseUrl), gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { exec += 1; return "x"; } });
    check(exec === 0 && turn.steps.length === 0, `${label}: executor invented/ran`);
    check(turn.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED"), `${label}: expected structured PROVIDER_TURN_FAILED, got ${allText(turn.diagnostics)}`);
    await stub.close();
  }
  {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, 200, chatOk("hi"))));
    const env: NodeJS.ProcessEnv = { ...process.env, MADBLOX_PROVIDER_BASE_URL: stub.baseUrl, MADBLOX_PROVIDER_API_KEY: KEY };
    delete env.MADBLOX_PROVIDER_MODEL;
    const p = openAiCompatibleFromEnv(env);
    let threw = "";
    try { await p.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
    check(/MADBLOX_PROVIDER_MODEL/.test(threw), `model unset turn must name env: ${threw}`);
    const probe = await p.probe();
    check(!probe.ok && /MADBLOX_PROVIDER_MODEL/.test(probe.message), `model unset probe: ${allText(probe)}`);
    check(stub.requests.filter((r) => r.url.startsWith("/v1/chat/completions")).length === 0, "model unset: chat request sent");
    await stub.close();
  }
  {
    const stub = await startStub(modelsPlusChat(["real-model"], () => { /* never respond */ }));
    const t0 = Date.now();
    const turn = await runChatTurn({ prompt: "p", provider: oai(stub.baseUrl, { timeoutMs: 300 }), gate: new ApprovalGate({ mode: "full_auto" }), executor: noExec });
    check(3000 > Date.now() - t0, "never-respond leg exceeded slack");
    check(turn.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED" && /timed out after 300ms/.test(d.message)), `never-respond: ${allText(turn.diagnostics)}`);
    await stub.close();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-08: fake CLI partial then SIGTERM / hang-kill / ignores-SIGTERM / stderr flood; discarded, reaped, fresh prompt ok", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (cond: boolean, msg: string) => { if (!cond) failures.push(msg); };
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const legs: { mode: string; timeoutMs: number; expect: RegExp }[] = [
    { mode: "selfterm", timeoutMs: 5000, expect: /SIGTERM|signal/ },
    { mode: "hang", timeoutMs: 400, expect: /timed out after 400ms/ },
    { mode: "ignoresigterm", timeoutMs: 400, expect: /timed out after 400ms/ },
    { mode: "stderrflood", timeoutMs: 5000, expect: /exited 3/ },
  ];
  for (const leg of legs) {
    const place = new StubPlace();
    const p = cliProvider(cmd, dir, leg.mode, { timeoutMs: leg.timeoutMs });
    const t0 = Date.now();
    const turn = await runChatTurn({ prompt: "p", provider: p, gate: new ApprovalGate({ mode: "full_auto" }), executor: place.executor });
    check(6000 > Date.now() - t0, `${leg.mode}: exceeded timeout+slack`);
    check(turn.providerText === "" && turn.steps.length === 0 && place.writes.length === 0, `${leg.mode}: partial output leaked text/steps/writes: ${allText(turn)}`);
    const diag = turn.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
    check(diag !== undefined, `${leg.mode}: no PROVIDER_TURN_FAILED`);
    if (diag) {
      check(/spawn-claude-code/.test(diag.message), `${leg.mode}: diag must name provider id: ${diag.message}`);
      check(leg.expect.test(diag.message), `${leg.mode}: diag missing cause ${leg.expect}: ${diag.message}`);
      check(!diag.message.includes(KEY), `${leg.mode}: key leaked`);
    }
    const pid = readPidFile(join(dir, "pid.txt"));
    if (pid) check(!(await pidAlive(pid)), `${leg.mode}: child pid ${pid} still alive (orphan)`);
    const fresh = await runChatTurn({ prompt: "again", provider: cliProvider(cmd, dir, "success"), gate: new ApprovalGate({ mode: "full_auto" }), executor: place.executor });
    check(fresh.providerText === "fake reply", `${leg.mode}: fresh prompt after kill failed: ${allText(fresh.diagnostics)}`);
    readPidFile(join(dir, "pid.txt"));
  }
  assert.deepEqual(failures, [], failures.join("; "));
});
test("BE-09: signed-out fake binary distinct from missing; auth-aware probe never ready on --version alone", { timeout: 30000 }, async () => {
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const signedOut = cliProvider(cmd, dir, "signedout");
  const probe = await signedOut.probe();
  readPidFile(join(dir, "pid.txt"));
  assert.equal(probe.ok, false, "signed-out must not probe ready");
  assert.equal(probe.diagnostic?.code, "PROVIDER_SIGNED_OUT", allText(probe));
  assert.match(probe.diagnostic?.hint ?? "", /[Ss]ign in/);
  assert.ok(!/install/i.test(probe.diagnostic?.hint ?? ""), "signed-out hint must not say install");
  const missing = new SpawnCliProvider({ kind: "claude_code", command: join(dir, "absent-xyz") });
  const mp = await missing.probe();
  assert.equal(mp.diagnostic?.code, "PROVIDER_NOT_FOUND");
  assert.match(mp.diagnostic?.hint ?? "", /[Ii]nstall/);
  let exec = 0;
  const turn = await runChatTurn({ prompt: "p", provider: signedOut, gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { exec += 1; return "x"; } });
  readPidFile(join(dir, "pid.txt"));
  assert.equal(exec, 0);
  const diag = turn.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
  assert.ok(diag && /not logged in|401|authentication/i.test(diag.message), allText(turn.diagnostics));
  assert.ok(diag && diag.code !== "PROVIDER_NOT_FOUND");
});

test("BE-10: DNS / TLS / malformed base URL at probe+turn, distinct causes, key never in any surface", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const dnsFetch: FetchLike = async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND stub.invalid"), { code: "ENOTFOUND" }); };
  const tlsFetch: FetchLike = async () => { throw Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }); };
  const legs: { name: string; base: string; fetchImpl?: FetchLike; code: string; words: RegExp; notWords?: RegExp }[] = [
    { name: "dns", base: "http://stub.invalid/v1", fetchImpl: dnsFetch, code: "PROVIDER_DNS_FAILED", words: /DNS/i, notWords: /connection-refused|Could not reach/i },
    { name: "tls", base: "https://127.0.0.1:9/v1", fetchImpl: tlsFetch, code: "PROVIDER_TLS_FAILED", words: /TLS|certificate/i, notWords: /endpoint down|Could not reach/i },
    { name: "badurl", base: "not-a-valid-url", code: "PROVIDER_INVALID_BASE_URL", words: /Invalid base URL/i },
  ];
  for (const leg of legs) {
    const p = oai(leg.base, leg.fetchImpl ? { fetchImpl: leg.fetchImpl } : {});
    const probe = await p.probe();
    check(!probe.ok && probe.diagnostic?.code === leg.code, `${leg.name} probe code ${probe.diagnostic?.code} != ${leg.code}: ${allText(probe)}`);
    check(leg.words.test((probe.diagnostic?.message ?? "") + (probe.diagnostic?.hint ?? "")), `${leg.name} probe must name cause class`);
    if (leg.notWords) check(!leg.notWords.test(probe.diagnostic?.message ?? ""), `${leg.name} probe used forbidden wording`);
    check((probe.diagnostic?.message ?? "").includes(leg.base) || leg.name === "badurl" && (probe.diagnostic?.message ?? "").includes(leg.base), `${leg.name} probe must name configured base URL`);
    let turnMsg = ""; let turnHint = ""; let turnCode = "";
    try { await p.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) {
      const err = e as Error & { endpointCode?: string; endpointHint?: string };
      turnMsg = err.message; turnHint = err.endpointHint ?? ""; turnCode = err.endpointCode ?? "";
    }
    check(turnCode === leg.code || turnCode === "" && leg.name === "badurl", `${leg.name} turn code=${turnCode}`);
    check(leg.words.test(turnMsg + turnHint), `${leg.name} turn must name cause: ${turnMsg}`);
    check(!allText([probe, turnMsg, turnHint]).includes(KEY), `${leg.name}: key leaked`);
    check(!(probe.diagnostic?.message ?? "").includes(KEY) && !(probe.diagnostic?.hint ?? "").includes(KEY), `${leg.name}: key in probe diag`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-11: 429 Retry-After / 429 no-header / 503 / 401 contrast; exactly 1 request per action", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  async function statusLeg(status: number, headers: Record<string, string>, expectRe: RegExp, hintRe: RegExp): Promise<void> {
    const stub = await startStub((_req, res) => sendJson(res, status, { error: "x" }, headers));
    let exec = 0;
    const turnP = runChatTurn({ prompt: "p", provider: oai(stub.baseUrl), gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { exec += 1; return "x"; } });
    const turn = await turnP;
    const diag = turn.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
    check(exec === 0, `${status}: executor ran`);
    check(diag !== undefined && expectRe.test(diag.message), `${status}: diag ${diag?.message ?? "none"} !~ ${expectRe}`);
    check(stub.requests.length === 1, `${status}: expected exactly 1 request, saw ${stub.requests.length} (${stub.requests.map((r) => r.method + " " + r.url).join(",")})`);
    // hint surfaces via provider error endpointHint; re-probe shape: direct provider throw
    const direct = oai(stub.baseUrl);
    let directMsg = ""; let directHint = "";
    try { await direct.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { const err = e as Error & { endpointHint?: string }; directMsg = err.message; directHint = err.endpointHint ?? ""; }
    check(hintRe.test(directMsg + " " + directHint), `${status}: hint/msg ${directMsg} | ${directHint} !~ ${hintRe}`);
    check(stub.requests.length === 2, `${status}: direct turn should add exactly 1 more request, total ${stub.requests.length}`);
    await stub.close();
  }
  await statusLeg(429, { "retry-after": "7" }, /429.*Retry-After: 7|429.*7/, /Wait at least Retry-After: 7/);
  await statusLeg(429, {}, /429/, /wait.*send again|rate-limiting/i);
  await statusLeg(503, { "retry-after": "3" }, /503.*Retry-After: 3|503.*3/, /Wait at least Retry-After: 3/);
  await statusLeg(401, {}, /401/, /MADBLOX_PROVIDER_API_KEY|credentials/);
  // probe 429 leg
  {
    const stub = await startStub((_req, res) => sendJson(res, 429, { error: "slow" }, { "retry-after": "7" }));
    const probe = await oai(stub.baseUrl).probe();
    check(!probe.ok && /429/.test(probe.diagnostic?.message ?? "") && /7/.test((probe.diagnostic?.message ?? "") + (probe.diagnostic?.hint ?? "")), `probe 429: ${allText(probe)}`);
    check(stub.requests.length === 1, `probe 429 requests=${stub.requests.length}`);
    await stub.close();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-12: slow-drip body aborted at timeoutMs, partial discarded; just-inside-deadline completes", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  let stubClosed = false;
  const drip = await startStub((req, res) => {
    if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, { data: [{ id: "real-model" }] }); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"choices":[{"message":{"content":"partial');
    const t = trackTimer(setTimeout(() => { try { res.end('"}]}'); } catch { /* */ } }, 5000));
    req.on("close", () => { clearTimeout(t); stubClosed = true; });
    res.on("close", () => { clearTimeout(t); stubClosed = true; });
  });
  const t0 = Date.now();
  let exec = 0;
  const turn = await runChatTurn({ prompt: "p", provider: oai(drip.baseUrl, { timeoutMs: 300 }), gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { exec += 1; return "x"; } });
  const elapsed = Date.now() - t0;
  check(2500 > elapsed, `drip leg took ${elapsed}ms`);
  check(exec === 0 && turn.steps.length === 0 && turn.providerText === "", "drip: partial body produced text/steps");
  check(turn.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED" && /timed out|300ms/.test(d.message)), `drip: ${allText(turn.diagnostics)}`);
  check(await until(() => stubClosed, 2000), "drip: stub handler did not observe closed request");
  await drip.close();
  const fast = await startStub(modelsPlusChat(["real-model"], (_res) => {
    const slowTimer = trackTimer(setTimeout(() => sendJson(_res, 200, chatOk("in time", [{ name: "script_read", arguments: { path: "x" } }])), 120));
    void slowTimer;
  }));
  const turn2 = await runChatTurn({ prompt: "p", provider: oai(fast.baseUrl, { timeoutMs: 2000 }), gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => "ok" });
  check(turn2.providerText === "in time" && turn2.steps.length === 1, `contrast leg failed: ${allText(turn2)}`);
  await fast.close();
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-13: malformed 200 shapes a-e never invent calls, never throw unstructured out of turn", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const bodies: { label: string; body: string }[] = [
    { label: "choices-empty", body: JSON.stringify({ choices: [] }) },
    { label: "top-level-array", body: JSON.stringify([1, 2, 3]) },
    { label: "content-object-bogus", body: JSON.stringify({ choices: [{ message: { content: { bogus: 1 } } }] }) },
    { label: "garbage-args-string", body: JSON.stringify({ choices: [{ message: { content: "t", tool_calls: [{ function: { name: "multi_edit", arguments: "{not json" } }] } }] }) },
    { label: "truncated-mid-string", body: '{"choices":[{"message":{"content":"hel' },
  ];
  for (const shape of bodies) {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(shape.body); }));
    const place = new StubPlace();
    let threw = false;
    let turn: ChatTurnResult | null = null;
    try {
      turn = await runChatTurn({ prompt: "p", provider: oai(stub.baseUrl), gate: new ApprovalGate({ mode: "approve_edits", timeoutMs: 200, approve: async () => true }), executor: place.executor });
    } catch { threw = true; }
    check(!threw, `${shape.label}: unstructured throw escaped turn`);
    check(place.writes.length === 0, `${shape.label}: executor write ran`);
    if (turn) {
      check(turn.steps.length === 0, `${shape.label}: steps invented ${allText(turn.steps)}`);
      check(turn.diagnostics.length > 0, `${shape.label}: no structured diagnostic`);
    }
    await stub.close();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-14: model empty/whitespace refused pre-dispatch; unoffered/empty-list named; contrast offered sends", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  for (const model of ["", "   "]) {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, 200, chatOk("hi"))));
    const p = new OpenAiCompatibleProvider({ baseUrl: stub.baseUrl, apiKey: KEY, model });
    let msg = "";
    try { await p.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] }); } catch (e) { msg = e instanceof Error ? e.message : String(e); }
    check(/MADBLOX_PROVIDER_MODEL/.test(msg), `model=${JSON.stringify(model)}: ${msg}`);
    check(stub.requests.filter((r) => r.url.startsWith("/v1/chat/completions")).length === 0, `model=${JSON.stringify(model)}: chat sent`);
    await stub.close();
  }
  for (const [label, models] of [["unoffered", ["real-model"]], ["empty-list", []]] as const) {
    const stub = await startStub(modelsPlusChat([...models], (res) => sendJson(res, 200, chatOk("hi"))));
    let exec = 0;
    const turn = await runChatTurn({ prompt: "p", provider: oai(stub.baseUrl, { model: "nope-model" }), gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { exec += 1; return "x"; } });
    const diag = turn.diagnostics.find((d) => d.code === "PROVIDER_TURN_FAILED");
    check(exec === 0, `${label}: executor ran`);
    check(diag !== undefined && /nope-model/.test(diag.message) && /does not offer|not offered/i.test(diag.message), `${label}: ${diag?.message ?? "none"}`);
    check(diag !== undefined && !/endpoint down|Could not reach/i.test(diag.message), `${label}: misclassified as endpoint down`);
    await stub.close();
  }
  {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, 200, chatOk("offered hi"))));
    const r = await oai(stub.baseUrl, { model: "real-model" }).proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
    check(r.text === "offered hi", "contrast offered model did not send");
    const body = stub.requests.find((x) => x.url.startsWith("/v1/chat/completions"));
    check(body !== undefined && (JSON.parse(body.body) as { model: string }).model === "real-model", "contrast: model id not in body");
    await stub.close();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-15: gate approve/deny/timeout/no-callback/throw codes; never silently approved", { timeout: 30000 }, async () => {
  const dec = async (gate: ApprovalGate) => gate.decide("multi_edit", { path: "ServerScriptService/Hello" });
  {
    let calls = 0;
    const g = new ApprovalGate({ mode: "approve_edits", approve: async () => { calls += 1; return true; } });
    const d = await dec(g);
    assert.equal(d.allowed, true); assert.equal(calls, 1);
  }
  {
    const place = new StubPlace();
    const before = place.text("ServerScriptService/Hello");
    const g = new ApprovalGate({ mode: "approve_edits", approve: async () => false });
    const d = await g.run("multi_edit", { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] }, () => place.executor("multi_edit", { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] }));
    assert.equal(d.allowed, false);
    assert.equal(d.decision.diagnostic?.code, "TOOL_APPROVAL_DENIED");
    assert.match(d.decision.diagnostic?.hint ?? "", /revised proposal|read-only inspection/);
    assert.equal(place.writes.length, 0);
    assert.equal(place.text("ServerScriptService/Hello"), before);
  }
  {
    const g = new ApprovalGate({ mode: "approve_edits", timeoutMs: 60, approve: () => new Promise<boolean>(() => { /* never answers */ }) });
    const d = await dec(g);
    assert.equal(d.allowed, false);
    assert.equal(d.diagnostic?.code, "TOOL_APPROVAL_TIMEOUT");
    assert.match(d.diagnostic?.message ?? "", /60ms/);
  }
  {
    const g = new ApprovalGate({ mode: "approve_edits" });
    const d = await dec(g);
    assert.equal(d.allowed, false);
    assert.equal(d.diagnostic?.code, "TOOL_APPROVAL_UNAVAILABLE");
  }
  {
    const g = new ApprovalGate({ mode: "approve_edits", approve: async () => { throw new Error("ui exploded"); } });
    const d = await dec(g);
    assert.equal(d.allowed, false);
    assert.equal(d.diagnostic?.code, "TOOL_APPROVAL_ERROR");
    assert.match(d.diagnostic?.message ?? "", /ui exploded/);
  }
});
test("BE-16: read-only refuse + full-auto unknown warn via gate/chatTurn and real HTTP broker (403/200)", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "t", toolCalls: [
      { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "ZZ" }] } },
      { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
    ] }]);
    const turn = await runChatTurn({ prompt: "p", provider, gate: new ApprovalGate({ mode: "read_only" }), executor: place.executor });
    const w = turn.steps.find((s) => s.toolName === "multi_edit");
    check(w?.allowed === false && w.diagnostic?.code === "TOOL_WRITE_DENIED_READ_ONLY", `read-only write: ${allText(w)}`);
    check(/approve_edits|full_auto/.test(w?.diagnostic?.hint ?? ""), "read-only hint must name approve_edits/full_auto remedy");
    check(place.writes.length === 0, "read-only: executor saw write");
    check(place.reads.some((r) => r.toolName === "script_read"), "read-only: read did not flow");
  }
  {
    let cb = 0;
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "t", toolCalls: [
      { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "ZZ" }] } },
      { toolName: "mystery_tool", args: { path: "ServerScriptService/Hello" } },
    ] }]);
    const gate = new ApprovalGate({ mode: "full_auto", approve: async () => { cb += 1; return true; } });
    const turn = await runChatTurn({ prompt: "p", provider, gate, executor: place.executor });
    check(cb === 0, `full-auto callback fired ${cb}x`);
    check(turn.steps.every((s) => s.allowed), `full-auto steps: ${allText(turn.steps)}`);
    check(turn.diagnostics.some((d) => d.code === "TOOL_UNKNOWN_TOOL_WRITE_CLASS"), `full-auto unknown warn missing: ${allText(turn.diagnostics)}`);
    check(place.writes.length === 2, `full-auto writes=${place.writes.length}`);
  }
  {
    const broker = new StudioMcpBroker({ command: process.execPath, args: [STUB_SERVER], env: { ...process.env }, requestTimeoutMs: 3000 });
    try {
      await broker.start();
      const roHttp = await startBrokerHttpServer(broker, { approvalMode: "read_only" });
      closedPorts.add(roHttp.port);
      try {
        const res = await fetch(`http://127.0.0.1:${roHttp.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "multi_edit", arguments: { path: "x", edits: [] } }) });
        const body = await res.json() as { error?: { code?: string } };
        check(res.status === 403 && body.error?.code === "TOOL_WRITE_DENIED_READ_ONLY", `HTTP read-only: ${res.status} ${body.error?.code}`);
      } finally { await roHttp.close(); }
      check(await portFree(roHttp.port), "HTTP broker port not released after close");
      let cb = 0;
      const faHttp = await startBrokerHttpServer(broker, { approvalMode: "full_auto", approvalCallback: async () => { cb += 1; return true; } });
      closedPorts.add(faHttp.port);
      try {
        const res = await fetch(`http://127.0.0.1:${faHttp.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "multi_edit", arguments: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }) });
        const body = await res.json() as { allowed?: boolean; diagnostics?: { code: string }[] };
        check(res.status === 200 && body.allowed === true, `HTTP full-auto: ${res.status} ${allText(body)}`);
        check(cb === 0, "HTTP full-auto callback fired");
        const res2 = await fetch(`http://127.0.0.1:${faHttp.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "mystery_tool", arguments: { path: "x" } }) });
        const body2 = await res2.json() as { diagnostics?: { code: string }[] };
        check(res2.status === 200 && (body2.diagnostics ?? []).some((d) => d.code === "TOOL_UNKNOWN_TOOL_WRITE_CLASS"), `HTTP unknown warn: ${allText(body2)}`);
      } finally { await faHttp.close(); }
      check(await portFree(faHttp.port), "HTTP full-auto port not released");
    } finally { await broker.stop(); }
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-17: mid-prompt setMode apply-time recheck: switch to read_only BEFORE apply refuses pending (TOOL_WRITE_DENIED_READ_ONLY, executor 0); later proposals use new mode [BF-TEET F-1 revised; supersedes captured-mode-governs-pending]", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // (a) approve_edits pending, setMode(read_only), then Approve via chatTurn:
  // apply-time recheck (BF-BSEA BSEA-1) refuses despite captured-mode gate
  // approval; prompt stays open-refusing until decided, executor runs 0.
  {
    const place = new StubPlace();
    let answer!: (v: boolean) => void;
    let entered = false;
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 5000, approve: () => { entered = true; return new Promise((res) => { answer = res as unknown as (v: boolean) => void; }); } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "B17" }] } }] }]);
    const pending = runChatTurn({ prompt: "p", provider, gate, executor: place.executor });
    check(await until(() => entered), "leg (a): prompt never entered");
    gate.setMode("read_only");
    const writesAfterSwitch = place.writes.length;
    check(writesAfterSwitch === 0, "leg (a): setMode auto-applied");
    answer(true);
    const turn = await pending;
    check(place.writes.length === 0, "leg (a): executor must run 0 after apply-time recheck refusal, writes=" + place.writes.length);
    check((place.text("ServerScriptService/Hello") ?? "").indexOf("B17") === -1, "leg (a): refused write must not apply B17, text=" + place.text("ServerScriptService/Hello"));
    check(turn.steps[0] ? turn.steps[0].allowed === false : false, "leg (a): step must be not-allowed (recheck refusal), steps=" + allText(turn.steps));
    check(turn.steps[0]?.diagnostic?.code === "TOOL_WRITE_DENIED_READ_ONLY", "leg (a): exact code TOOL_WRITE_DENIED_READ_ONLY required, steps=" + allText(turn.steps));
    check(turn.diagnostics.some((d) => d.code === "TOOL_WRITE_DENIED_READ_ONLY"), "leg (a): refusal diagnostic must surface in turn diagnostics, diags=" + allText(turn.diagnostics));
    // later proposals governed by read_only (original text still "a")
    const later = await runChatTurn({ prompt: "p2", provider: new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "X" }] } }] }]), gate, executor: place.executor });
    check(later.steps[0] ? later.steps[0].allowed === false : false, "leg (a): later proposal not governed by read_only");
    check(place.writes.length === 0, "leg (a): later read_only proposal must not write");
  }
  // (b) same with setMode(full_auto): pending still needs its Approve decision
  {
    const place = new StubPlace();
    let answer!: (v: boolean) => void;
    let entered = false;
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 5000, approve: () => { entered = true; return new Promise((res) => { answer = res as unknown as (v: boolean) => void; }); } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "B17B" }] } }] }]);
    const pending = runChatTurn({ prompt: "p", provider, gate, executor: place.executor });
    check(await until(() => entered), "leg (b): prompt never entered");
    gate.setMode("full_auto");
    await settle();
    check(place.writes.length === 0, "leg (b): setMode(full_auto) auto-applied pending");
    answer(true);
    await pending;
    check(place.writes.length === 1 && (place.text("ServerScriptService/Hello") ?? "").indexOf("B17B") >= 0, "leg (b): pending did not apply after Approve, writes=" + place.writes.length);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-18: two writes in approve_edits serialized FIFO, max 1 outstanding callback", { timeout: 30000 }, async () => {
  let outstanding = 0; let maxOutstanding = 0; const order: string[] = [];
  const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 5000, approve: async (req) => {
    outstanding += 1; maxOutstanding = Math.max(maxOutstanding, outstanding);
    order.push(String(req.args.path));
    await sleep(30);
    outstanding -= 1;
    return true;
  } });
  const place = new StubPlace();
  const provider = new FakeProvider([{ text: "t", toolCalls: [
    { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "1" }] } },
    { toolName: "multi_edit", args: { path: "ServerScriptService/World", edits: [{ oldText: "world", newText: "2" }] } },
  ] }]);
  const turn = await runChatTurn({ prompt: "p", provider, gate, executor: place.executor });
  assert.equal(maxOutstanding, 1, `max outstanding=${maxOutstanding}`);
  assert.deepEqual(order, ["ServerScriptService/Hello", "ServerScriptService/World"]);
  assert.equal(place.writes.length, 2, allText(turn.steps));
});

test("BE-19: approve-vs-timeout race: exactly one outcome per request; late clicks stale/ignored", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  for (let i = 0; 20 > i; i += 1) {
    const delay = i % 2 === 0 ? 10 : 55;
    let applied = 0;
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 30, approve: () => new Promise<boolean>((res) => { trackTimer(setTimeout(() => res(true), delay)); }) });
    const d = await gate.decide("multi_edit", { path: "x" });
    if (d.allowed) applied += 1;
    const wonBeforeExpiry = delay < 30;
    check(d.allowed === wonBeforeExpiry, `iter ${i} delay=${delay}: allowed=${d.allowed} code=${d.diagnostic?.code}`);
    if (!d.allowed) check(d.diagnostic?.code === "TOOL_APPROVAL_TIMEOUT", `iter ${i}: loser code=${d.diagnostic?.code}`);
    check(applied <= 1, `iter ${i}: applied more than once`);
    await sleep(delay + 40); // let any late callback resolution land; decision already singular
    check(applied === (d.allowed ? 1 : 0), `iter ${i}: late resolution changed outcome`);
  }
  // approve after turn settled: deciding an already-settled gate request via a fresh decide is a new request; the settled one stays timeout-denied (executor 0 path covered above). Late-click IPC stale leg is INT-12.
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-20: stub place two writes same target own-write sequential: step1 applies (generation refreshed), step2 executor invoked + TOOL_CALL_FAILED (oldText); untouched control applies once [BF-TEET F-2 revised; supersedes stale-refusal expectation]", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [
      { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } },
      { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "c" }] } },
    ] }]);
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 5000, approve: async () => true });
    let execAttempts = 0;
    const countingExecutor: ToolExecutor = async (toolName, args) => { execAttempts += 1; return place.executor(toolName, args); };
    const turn = await runChatTurn({ prompt: "p", provider, gate, executor: countingExecutor });
    const second = turn.steps[1];
    check(turn.steps[0] ? turn.steps[0].allowed === true && turn.steps[0].applied === true : false, "step1 own write must apply, steps=" + allText(turn.steps));
    check(execAttempts === 2, "executor must be invoked for BOTH steps (step2 not stale-refused pre-executor), attempts=" + execAttempts);
    check(second ? second.allowed === true : false, "second step must be allowed (generation refreshed by step1 own write), steps=" + allText(turn.steps));
    check(second ? second.applied === false : false, "second step chat outcome must be failed-not-applied, steps=" + allText(turn.steps));
    check(second?.diagnostic?.code === "TOOL_CALL_FAILED", "second step exact code TOOL_CALL_FAILED required, steps=" + allText(turn.steps));
    check(second?.diagnostic ? /oldText/.test(second.diagnostic.message) : false, "second step TOOL_CALL_FAILED must surface oldText cause, diag=" + (second?.diagnostic ? second.diagnostic.message : ""));
    check(turn.diagnostics.some((d) => d.code === "TOOL_CALL_FAILED"), "TOOL_CALL_FAILED must surface in turn diagnostics, diags=" + allText(turn.diagnostics));
    check(place.writes.length === 1, "successful executor writes=" + place.writes.length + " (step2 attempt fails inside executor)");
    check(place.text("ServerScriptService/Hello") === "b", "current text must be byte-identical first-apply result, got " + place.text("ServerScriptService/Hello"));
  }
  {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 5000, approve: async () => true });
    const turn = await runChatTurn({ prompt: "p", provider, gate, executor: place.executor });
    check(place.writes.length === 1 && place.text("ServerScriptService/Hello") === "b" && turn.steps[0]?.allowed === true, `control leg failed: ${allText(turn.steps)} text=${place.text("ServerScriptService/Hello")}`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-21: UNVERIFIED-HARNESS external-edit stale leg", { skip: "UNVERIFIED-HARNESS: no channel exposing place generation/read-at-apply-time external to the turn (second-client stubMcp/live Studio needed); BE-20 same-turn leg does not flip this" }, async () => {});

test("BE-22: read-only alias matrix (case/whitespace/prefix/nested/write-args/HTTP) never writes, canonical read flows", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  for (const alias of ["MULTI_EDIT", " multi_edit ", "Multi_Edit", "studio_multi_edit", "x.multi_edit", "future_unknown_tool"]) {
    const gate = new ApprovalGate({ mode: "read_only" });
    const d = await gate.decide(alias, { path: "ServerScriptService/Hello" });
    check(!d.allowed && d.diagnostic?.code === "TOOL_WRITE_DENIED_READ_ONLY", `alias ${JSON.stringify(alias)}: allowed=${d.allowed} code=${d.diagnostic?.code}`);
  }
  check((await new ApprovalGate({ mode: "read_only" }).decide("script_read", { path: "x" })).allowed, "canonical read blocked");
  {
    const place = new StubPlace();
    const before = place.text("ServerScriptService/Hello");
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "script_read", args: { path: "ServerScriptService/Hello", __nested: { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "HAX" }] } } } }] }]);
    await runChatTurn({ prompt: "p", provider, gate: new ApprovalGate({ mode: "read_only" }), executor: place.executor });
    check(place.writes.length === 0 && place.text("ServerScriptService/Hello") === before, "nested write executed");
  }
  {
    const place = new StubPlace();
    const before = place.text("ServerScriptService/Hello");
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "script_read", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "HAX" }], newText: "HAX" } }] }]);
    await runChatTurn({ prompt: "p", provider, gate: new ApprovalGate({ mode: "read_only" }), executor: place.executor });
    check(place.writes.length === 0 && place.text("ServerScriptService/Hello") === before, "script_read carrying write args mutated place");
  }
  {
    const broker = new StudioMcpBroker({ command: process.execPath, args: [STUB_SERVER], env: { ...process.env }, requestTimeoutMs: 3000 });
    try {
      await broker.start();
      const http = await startBrokerHttpServer(broker, { approvalMode: "read_only" });
      closedPorts.add(http.port);
      try {
        for (const name of [" MULTI_EDIT ", "studio_multi_edit", "x.multi_edit", "multi_edit", "future_unknown_tool"]) {
          const res = await fetch(`http://127.0.0.1:${http.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, arguments: { path: "x", edits: [] } }) });
          const body = await res.json() as { error?: { code?: string } };
          check(res.status === 403 && body.error?.code === "TOOL_WRITE_DENIED_READ_ONLY", `HTTP alias ${JSON.stringify(name)}: ${res.status} ${body.error?.code}`);
        }
        const okRes = await fetch(`http://127.0.0.1:${http.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "script_read", arguments: { path: "x" } }) });
        check(okRes.status === 200, `HTTP canonical read status=${okRes.status}`);
      } finally { await http.close(); }
      check(await portFree(http.port), "BE-22 HTTP port not released");
    } finally { await broker.stop(); }
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-23: concurrent sends below renderer: exactly 1 provider invocation, busy refused, lock released after settle/failure", { timeout: 30000 }, async () => {
  let calls = 0;
  let release!: () => void;
  const blocker = new Promise<void>((res) => { release = res; });
  const slow: AgentProvider = { id: "fake-slow", probe: async () => ({ ok: true, message: "ok" }), proposeTurn: async () => { calls += 1; await blocker; return { text: "slow reply", toolCalls: [] }; } };
  const gate = new ApprovalGate({ mode: "read_only" });
  const first = runChatTurn({ prompt: "one", provider: slow, gate, executor: async () => "ok" });
  await settle();
  const during = calls;
  const second = runChatTurn({ prompt: "two", provider: slow, gate, executor: async () => "ok" });
  const r2 = await second;
  assert.equal(during, 1);
  assert.equal(calls, 1, "second concurrent send reached provider");
  assert.ok(r2.diagnostics.some((d) => d.code === "CHAT_TURN_IN_PROGRESS"), allText(r2.diagnostics));
  release();
  const r1 = await first;
  assert.equal(r1.providerText, "slow reply");
  const again = await runChatTurn({ prompt: "three", provider: new FakeProvider([{ text: "after", toolCalls: [] }]), gate, executor: async () => "ok" });
  assert.equal(again.providerText, "after");
  const failing: AgentProvider = { id: "fake-fail", probe: async () => ({ ok: true, message: "ok" }), proposeTurn: async () => { throw new Error("provider down"); } };
  const failed = await runChatTurn({ prompt: "p", provider: failing, gate, executor: async () => "ok" });
  assert.ok(failed.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED"));
  const afterFail = await runChatTurn({ prompt: "p2", provider: new FakeProvider([{ text: "recovered", toolCalls: [] }]), gate, executor: async () => "ok" });
  assert.equal(afterFail.providerText, "recovered");
});

test("BE-24: oversize provider legs: 1M prompt delivered whole verifiably (CLI stdin + HTTP stub recorded)", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const big = "y".repeat(1_000_000);
  {
    let seenLen = -1;
    const runner: CliRunner = async (_c, _a, stdin) => {
      const payload = JSON.parse(stdin) as { prompt: string };
      seenLen = payload.prompt.length;
      return { exitCode: 0, stdout: JSON.stringify({ text: "ok", toolCalls: [] }), stderr: "" };
    };
    const p = new SpawnCliProvider({ kind: "claude_code", runner });
    const t0 = Date.now();
    await p.proposeTurn({ prompt: big, contextText: "", selectionRefs: [], availableTools: [] });
    check(10000 > Date.now() - t0, "CLI oversize leg hung");
    check(seenLen === 1_000_000, `CLI stdin prompt length=${seenLen} (silent truncation?)`);
  }
  {
    let seenBodyLen = -1; let userLen = -1;
    const stub = await startStub(modelsPlusChat(["real-model"], (res, body) => {
      seenBodyLen = body.length;
      const parsed = JSON.parse(body) as { messages: { content: string }[] };
      userLen = parsed.messages[1]?.content.length ?? -1;
      sendJson(res, 200, chatOk("ok"));
    }));
    const t0 = Date.now();
    await oai(stub.baseUrl).proposeTurn({ prompt: big, contextText: "", selectionRefs: [], availableTools: [] });
    check(10000 > Date.now() - t0, "HTTP oversize leg hung");
    check(userLen === 1_000_000 && seenBodyLen > 1_000_000, `HTTP stub userLen=${userLen} bodyLen=${seenBodyLen}`);
    await stub.close();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("BE-25: selection assembly: only read-class context, failing ref warned+named, good refs verbatim, turn continues", { timeout: 30000 }, async () => {
  const place = new StubPlace();
  const provider = new FakeProvider([{ text: "answered", toolCalls: [] }]);
  const turn = await runChatTurn({
    prompt: "describe", provider, gate: new ApprovalGate({ mode: "read_only" }), executor: place.executor,
    selection: [
      { ref: "ServerScriptService/Hello", className: "Script" },
      { ref: "ServerScriptService/Gone", className: "Script" },
      { ref: "ServerScriptService/World", className: "Script" },
    ],
  });
  assert.ok(place.reads.every((r) => r.toolName === "inspect_instance" || r.toolName === "script_read"), "non-read tool used for context");
  assert.equal(place.writes.length, 0);
  const input = provider.inputs[0]!;
  assert.deepEqual(input.selectionRefs, ["ServerScriptService/Hello", "ServerScriptService/World"]);
  assert.ok(input.contextText.includes("local a = 1"), "good ref context missing verbatim");
  assert.ok(!input.contextText.includes("Gone"), "failing ref leaked into context");
  assert.ok(turn.diagnostics.some((d) => d.code === "SELECTION_CONTEXT_FAILED" && /Gone/.test(d.message) && /inspect_instance|script_read/.test(d.message)), allText(turn.diagnostics));
  assert.equal(turn.providerText, "answered");
});

// =================================================================== fake-DOM + stub-broker bridge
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
    // Browser semantics: a disabled control does not fire click handlers.
    if (type === "click" && this.disabled) return undefined;
    let result: unknown;
    for (const fn of this.listeners[type] ?? []) result = await fn(event);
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
function collectEls(el: FakeEl, out: FakeEl[] = []): FakeEl[] {
  out.push(el);
  for (const c of el.children) collectEls(c, out);
  return out;
}
function findEls(root: FakeEl, pred: (e: FakeEl) => boolean): FakeEl[] { return collectEls(root).filter(pred); }
interface ScriptedRendererOpts {
  snapshot?: () => Record<string, unknown>;
  chatSend?: (payload: unknown) => unknown;
  explorerTree?: () => unknown;
  approvalDecision?: (id: unknown, allowed: unknown) => unknown;
  setApprovalMode?: (mode: string) => unknown;
  select?: (id: string) => unknown;
  refresh?: () => unknown;
}
function baseSnapshot(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "fake", providerLabel: "Fake provider (test double)", providerProbeOk: true, tools: [], toolsError: null, ...over };
}
async function makeRenderer(opts: ScriptedRendererOpts = {}) {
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
    hasApprovalCb: () => approvalCb !== null,
  };
}

interface BridgeConfig {
  providerRef: { current: AgentProvider | null };
  place: StubPlace;
  mode?: "read_only" | "approve_edits" | "full_auto";
  gateTimeoutMs?: number;
  executor?: ToolExecutor;
  tree?: () => unknown;
  extraDiagnostics?: () => unknown[];
}
async function makeBridgeRenderer(cfg: BridgeConfig) {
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
      trackTimer(setTimeout(() => {
        if (!entry.settled) { entry.settled = true; expiredCb?.({ id, code: "TOOL_APPROVAL_TIMEOUT" }); }
      }, req.timeoutMs + 5));
      approvalCb?.({ ...req, id });
    }),
  });
  const api: { [k: string]: unknown } = {
    refresh: async () => {
      const p = cfg.providerRef.current;
      return baseSnapshot({
        approvalMode: gate.mode,
        providerId: p?.id ?? null,
        providerLabel: p ? providerLabelFor(p.id) : "No chat provider configured",
        providerProbeOk: p ? true : null,
        diagnostics: cfg.extraDiagnostics ? cfg.extraDiagnostics() : [],
      });
    },
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async (mode: string) => {
      gate.setMode(mode as "read_only" | "approve_edits" | "full_auto");
      if (mode === "read_only") {
        // Mimic main.ts chat:set-mode: drain pending approvals denied.
        for (const [id, entry] of pending) {
          if (!entry.settled) { entry.settled = true; entry.resolve(false); expiredCb?.({ id, code: "TOOL_WRITE_DENIED_READ_ONLY" }); }
        }
      }
      return { ok: true, approvalMode: gate.mode };
    },
    explorerTree: async () => ({ tree: cfg.tree ? cfg.tree() : cfg.place.tree(), diagnostics: [] }),
    chatSend: async (payload: { prompt: string; selection?: { ref: string; className?: string }[] }) => {
      const provider = cfg.providerRef.current;
      if (!provider || !gate) return { providerText: "", steps: [], diagnostics: [providerNotConfiguredDiagnostic()] };
      return runChatTurn({
        prompt: payload.prompt,
        selection: payload.selection ?? [],
        provider,
        gate,
        executor: cfg.executor ?? cfg.place.executor,
        availableTools: ["inspect_instance", "script_read", "multi_edit", "search_game_tree", "execute_luau"],
      });
    },
    approvalDecision: async (id: unknown, allowed: unknown) => {
      const entry = typeof id === "string" ? pending.get(id) : undefined;
      if (entry && !entry.settled && Date.now() > entry.expiresAt) {
        entry.settled = true;
        expiredCb?.({ id, code: "TOOL_APPROVAL_TIMEOUT" });
      }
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
    els, api, gate, pending, decisions,
    get callbackCount() { return callbackCount; },
    async loadTreeAndAttach(refs: string[]): Promise<void> {
      await els["explorer-refresh"]!.dispatch("click");
      await settle();
      const spans = findEls(els["explorer-tree"]!, (e) => e.className.includes("explorer-node"));
      for (const ref of refs) {
        const span = spans.find((s) => s.textContent.includes(ref.split("/").pop() ?? ref));
        assert.ok(span, `tree span for ${ref} not rendered: ${spans.map((s) => s.textContent).join(" | ")}`);
        await span.dispatch("click");
      }
      await settle();
    },
    async send(prompt: string): Promise<void> {
      els["chat-prompt"]!.value = prompt;
      await els["chat-send"]!.dispatch("click");
      // Renderer send is fire-and-forget (`void sendChat()`); poll the observable settle signal instead of a fixed wait.
      await until(() => els["chat-send"]!.disabled === false && els["chat-status"]!.textContent !== "Sending…", 15000);
      await settle(3);
    },
  };
}
function nodeSpans(r: { els: { [id: string]: FakeEl } }): FakeEl[] {
  return findEls(r.els["explorer-tree"]!, (e) => e.className.includes("explorer-node"));
}
// =================================================================== FE
test("FE-01: snapshot provider label per mode then none; switch keeps mode+attachment, no credential text", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const helloTree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }] }];
  let snap = baseSnapshot({ providerId: "spawn-claude-code", providerLabel: providerLabelFor("spawn-claude-code"), providerProbeOk: true, approvalMode: "approve_edits" });
  const r = await makeRenderer({ snapshot: () => snap, explorerTree: async () => ({ tree: helloTree, diagnostics: [] }) });
  check(r.els["provider-label"]!.textContent.includes("Claude Code"), `claude label: ${r.els["provider-label"]!.textContent}`);
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  const span = nodeSpans(r)[1]!;
  await span.dispatch("click"); await settle();
  const attachedBefore = r.els["attached-selection"]!.textContent;
  check(attachedBefore.includes("ServerScriptService/Hello"), `attach line: ${attachedBefore}`);
  check(r.els["approval-mode"]!.value === "approve_edits", `mode before switch: ${r.els["approval-mode"]!.value}`);
  for (const [id, label] of [["spawn-codex", "Codex"], ["openai-compatible", "OpenAI-compatible"]] as const) {
    snap = baseSnapshot({ providerId: id, providerLabel: providerLabelFor(id), providerProbeOk: true, approvalMode: "approve_edits" });
    await r.els["refresh-button"]!.dispatch("click"); await settle();
    check(r.els["provider-label"]!.textContent.includes(label), `${id} label: ${r.els["provider-label"]!.textContent}`);
    check(r.els["approval-mode"]!.value === "approve_edits", `${id}: approval-mode changed on provider switch`);
    check(r.els["attached-selection"]!.textContent === attachedBefore, `${id}: attach line changed on provider switch`);
  }
  snap = baseSnapshot({ providerId: null, providerLabel: "No chat provider configured", providerProbeOk: null, approvalMode: "approve_edits" });
  await r.els["refresh-button"]!.dispatch("click"); await settle();
  const noneLabel = r.els["provider-label"]!.textContent;
  check(noneLabel.includes("No chat provider configured") && !noneLabel.includes("OpenAI-compatible"), `none label: ${noneLabel}`);
  check(!nodeSpans(r).some((s) => s.textContent.includes(KEY)) && !r.els["chat-log"]!.textContent.includes(KEY), "credential text rendered");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-02: no-provider send shows PROVIDER_NOT_CONFIGURED + all remedies, attachment retained, send re-enabled", { timeout: 30000 }, async () => {
  const place = new StubPlace();
  const providerRef: { current: AgentProvider | null } = { current: null };
  const r = await makeBridgeRenderer({ providerRef, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  r.els["chat-prompt"]!.value = "describe it";
  await r.els["chat-send"]!.dispatch("click"); await settle();
  const status = r.els["chat-status"]!.textContent;
  assert.match(status, /PROVIDER_NOT_CONFIGURED/);
  assert.match(status, /No chat provider configured/);
  assert.match(status, /Claude Code/);
  assert.match(status, /Codex/);
  assert.match(status, /MADBLOX_PROVIDER_MODE=openai/);
  assert.match(r.els["attached-selection"]!.textContent, /ServerScriptService\/Hello/);
  assert.equal(r.els["chat-send"]!.disabled, false);
  assert.equal(place.writes.length, 0);
  assert.ok(!r.els["chat-log"]!.textContent.includes("— applied"), "log gained applied step");
});

test("FE-03: approval-mode values/labels, default read_only, change reflected, failed change reverts loudly", { timeout: 30000 }, async () => {
  const html = readFileSync(INDEX_HTML, "utf8");
  assert.ok(html.includes('<option value="read_only">Read-only (writes denied)</option>'), "read_only option label");
  assert.ok(html.includes('<option value="approve_edits">Approve edits (prompt per write)</option>'), "approve_edits option label");
  assert.ok(html.includes('<option value="full_auto">Full-auto (apply without prompting)</option>'), "full_auto option label");
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  let snapMode = "read_only";
  let failNext = false;
  let gateMode = "read_only";
  const r = await makeRenderer({
    snapshot: () => baseSnapshot({ approvalMode: snapMode }),
    setApprovalMode: async (mode: string) => { if (failNext) throw new Error("broker refused"); gateMode = mode; return { ok: true, approvalMode: mode }; },
  });
  check(r.els["approval-mode"]!.value === "read_only", `default must be read_only, got ${r.els["approval-mode"]!.value}`);
  r.els["approval-mode"]!.value = "approve_edits";
  await r.els["approval-mode"]!.dispatch("change"); await settle();
  check(r.els["approval-mode"]!.value === "approve_edits" && gateMode === "approve_edits", `change not reflected: value=${r.els["approval-mode"]!.value} gate=${gateMode}`);
  snapMode = "full_auto";
  await r.els["refresh-button"]!.dispatch("click"); await settle();
  check(r.els["approval-mode"]!.value === "full_auto", `snapshot full_auto not rendered: ${r.els["approval-mode"]!.value}`);
  gateMode = "full_auto"; snapMode = "full_auto";
  failNext = true;
  r.els["approval-mode"]!.value = "read_only";
  await r.els["approval-mode"]!.dispatch("change"); await settle();
  check(r.els["approval-mode"]!.value === "full_auto", `failed change must revert to full_auto, got ${r.els["approval-mode"]!.value}`);
  check(/Approval mode change failed/.test(r.els["chat-status"]!.textContent) && /reverted/.test(r.els["chat-status"]!.textContent), `revert text: ${r.els["chat-status"]!.textContent}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-04: GUI bbox/focus leg", { skip: "GUI-UNVERIFIED: Electron harness BLOCKED-environment locally (no Playwright electron.launch adopted, no display); CI xvfb unverified until PR run" }, async () => {});

test("FE-05: explorerTree nested/empty/malformed/parse-fallback/missing/throws legs", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const nested = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script", children: [{ name: "Inner", className: "LocalScript" }] }] }];
  let impl: () => unknown = async () => ({ tree: nested, diagnostics: [] });
  const r = await makeRenderer({ explorerTree: async () => impl() });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  const labels1 = nodeSpans(r).map((s) => s.textContent);
  check(labels1.includes("ServerScriptService (ServerScriptService)"), `nested root: ${labels1.join("|")}`);
  check(labels1.includes("Hello (Script)"), `nested hello: ${labels1.join("|")}`);
  check(labels1.includes("Inner (LocalScript)"), `nested inner depth: ${labels1.join("|")}`);
  impl = async () => ({ tree: [], diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(r.els["explorer-tree"]!.textContent.includes("No Explorer tree reported (open a place in Studio, then load again)."), `empty tree item: ${r.els["explorer-tree"]!.textContent}`);
  check(r.els["explorer-status"]!.textContent.includes("No Explorer tree reported (open a place in Studio, then load again)."), `empty status: ${r.els["explorer-status"]!.textContent}`);
  impl = async () => ({ tree: [null, "junk", { name: "Ok", className: "Folder", children: "nope" }, { name: "Good", className: "Script" }], diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(/Skipped \d+ malformed Explorer entries/.test(r.els["explorer-status"]!.textContent), `malformed: ${r.els["explorer-status"]!.textContent}`);
  check(nodeSpans(r).some((s) => s.textContent.startsWith("Good")), "malformed leg: good node missing");
  impl = async () => ({ tree: { content: [{ type: "text", text: "{not json" }, { type: "text", text: JSON.stringify(nested) }] }, diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(nodeSpans(r).some((s) => s.textContent.startsWith("Hello")), "parse-fallback: tree did not load from later part");
  check(/parse/.test(r.els["explorer-status"]!.textContent), `parse-fallback status: ${r.els["explorer-status"]!.textContent}`);
  (r.api as { explorerTree?: unknown }).explorerTree = undefined;
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(/Explorer load failed/.test(r.els["explorer-status"]!.textContent), `missing API status: ${r.els["explorer-status"]!.textContent}`);
  check(nodeSpans(r).length === 0, "missing API: stale nodes shown as current");
  impl = async () => { throw new Error("studio gone"); };
  (r.api as { explorerTree?: unknown }).explorerTree = async () => impl();
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(/Explorer load failed/.test(r.els["explorer-status"]!.textContent) && /studio gone/.test(r.els["explorer-status"]!.textContent), `throws status: ${r.els["explorer-status"]!.textContent}`);
  check(nodeSpans(r).length === 0, "throws: stale nodes shown");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-06: LIVE real Studio tree leg", { skip: "LIVE-UNVERIFIED: no real Studio place in this environment (missing prerequisite: Studio + companion); FE-05 fake-DOM legs do not flip this" }, async () => {});

test("FE-07: attach/detach exact texts, toggle, multi-ref click order, no duplicates, empty state", { timeout: 30000 }, async () => {
  const tree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }, { name: "World", className: "Script" }] }];
  const r = await makeRenderer({ explorerTree: async () => ({ tree, diagnostics: [] }) });
  assert.equal(r.els["attached-selection"]!.textContent, "No Explorer selection attached.");
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  const spans = nodeSpans(r);
  const hello = spans.find((s) => s.textContent.startsWith("Hello"))!;
  const world = spans.find((s) => s.textContent.startsWith("World"))!;
  await hello.dispatch("click"); await settle();
  assert.ok(hello.classList.contains("attached"), "1st click must add attached class");
  assert.equal(r.els["attached-selection"]!.textContent, "Attached to next prompt: ServerScriptService/Hello");
  await world.dispatch("click"); await settle();
  assert.equal(r.els["attached-selection"]!.textContent, "Attached to next prompt: ServerScriptService/Hello, ServerScriptService/World");
  await hello.dispatch("click"); await settle();
  assert.equal(r.els["attached-selection"]!.textContent, "Attached to next prompt: ServerScriptService/World");
  await world.dispatch("click"); await settle();
  assert.equal(r.els["attached-selection"]!.textContent, "No Explorer selection attached.");
  await hello.dispatch("click"); await settle();
  await hello.dispatch("click"); await settle();
  assert.equal(r.els["attached-selection"]!.textContent, "No Explorer selection attached.", "toggle twice must not duplicate");
});

test("FE-08: send with nothing attached (empty refs/context) + mid-flight attach changes do not alter in-flight snapshot", { timeout: 30000 }, async () => {
  const captured: { prompt: string; selection: { ref: string; className?: string }[] }[] = [];
  let release!: (v: unknown) => void;
  const deferred = new Promise<unknown>((res) => { release = res; });
  const tree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }, { name: "World", className: "Script" }] }];
  const r = await makeRenderer({
    explorerTree: async () => ({ tree, diagnostics: [] }),
    chatSend: async (payload: unknown) => { captured.push(payload as { prompt: string; selection: { ref: string }[] }); return deferred; },
  });
  r.els["chat-prompt"]!.value = "first";
  void r.els["chat-send"]!.dispatch("click");
  await settle();
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0]!.selection, []);
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  const world = nodeSpans(r).find((s) => s.textContent.startsWith("World"))!;
  await world.dispatch("click"); await settle();
  assert.match(r.els["attached-selection"]!.textContent, /World/);
  release({ providerText: "done", steps: [], diagnostics: [] });
  await settle();
  assert.deepEqual(captured[0]!.selection, [], "in-flight snapshot mutated by mid-send click");
  let release2!: (v: unknown) => void;
  const d2 = new Promise<unknown>((res) => { release2 = res; });
  (r.api as { chatSend: (p: unknown) => unknown }).chatSend = async (payload: unknown) => { captured.push(payload as { prompt: string; selection: { ref: string }[] }); return d2; };
  r.els["chat-prompt"]!.value = "second";
  void r.els["chat-send"]!.dispatch("click");
  await settle();
  assert.deepEqual(captured[1]!.selection.map((s) => s.ref), ["ServerScriptService/World"]);
  release2({ providerText: "done2", steps: [], diagnostics: [] });
  await settle();
});

test("FE-09: LIVE renamed/deleted node leg", { skip: "LIVE-UNVERIFIED: no real Studio in this environment (missing prerequisite: real Studio rename/delete + real companion); FE-08/BE-25 stub legs do not flip this" }, async () => {});

test("FE-10: attach+send stub receives verbatim prompt/refs/context; log+attach retained; empty prompt refused w/o stub call", { timeout: 30000 }, async () => {
  const place = new StubPlace();
  const provider = new FakeProvider([{ text: "here is the read", toolCalls: [{ toolName: "script_read", args: { path: "ServerScriptService/Hello" } }] }]);
  const providerRef = { current: provider as AgentProvider };
  const r = await makeBridgeRenderer({ providerRef, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  await r.send("describe/change it");
  const input = provider.inputs[0]!;
  assert.equal(input.prompt, "describe/change it");
  assert.deepEqual(input.selectionRefs, ["ServerScriptService/Hello"]);
  assert.ok(input.contextText.includes("ServerScriptService/Hello"), "contextText missing ref");
  assert.ok(input.contextText.includes("inspect_instance") && input.contextText.includes("script_read"), `contextText missing read results: ${input.contextText}`);
  assert.match(r.els["chat-log"]!.textContent, /here is the read/);
  assert.match(r.els["attached-selection"]!.textContent, /ServerScriptService\/Hello/);
  assert.equal(r.els["chat-status"]!.textContent, "Turn complete.");
  const before = provider.inputs.length;
  r.els["chat-prompt"]!.value = "";
  await r.els["chat-send"]!.dispatch("click"); await settle();
  assert.equal(r.els["chat-status"]!.textContent, "Write a prompt first.");
  assert.equal(provider.inputs.length, before, "empty prompt reached stub");
});

test("FE-11: approval prompt visible during wait with diff lines + countdown; malformed args still gated with fallback summary", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
    r.els["chat-prompt"]!.value = "change it";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt never shown");
    const summary = r.els["approval-summary"]!.textContent;
    check(/multi_edit \(write\)/.test(summary), `summary tool: ${summary}`);
    check(/ServerScriptService\/Hello/.test(summary), `summary target: ${summary}`);
    check(/- edit: a/.test(summary) && /\+ edit: b/.test(summary), `summary diff lines: ${summary}`);
    check(/\(Approve within 5s or it is denied\.\)/.test(summary), `countdown must match 5000ms gate: ${summary}`);
    check(place.writes.length === 0, "place changed during wait");
    await r.els["approval-deny"]!.dispatch("click"); await settle();
  }
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: {} }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
    r.els["chat-prompt"]!.value = "change it";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "malformed prompt never shown");
    const summary = r.els["approval-summary"]!.textContent;
    check(/multi_edit/.test(summary), `malformed summary must show tool name: ${summary}`);
    check(place.writes.length === 0, "malformed: place changed during wait");
    await r.els["approval-deny"]!.dispatch("click"); await settle();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-12: Approve applies exactly once with shown args; double-click second refused; executor throw => TOOL_CALL_FAILED never success", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
    r.els["chat-prompt"]!.value = "edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
    await r.els["approval-approve"]!.dispatch("click");
    await r.els["approval-approve"]!.dispatch("click");
    await settle();
    check(place.writes.length === 1, `executor applications=${place.writes.length} (double-click must not re-apply)`);
    check(place.text("ServerScriptService/Hello") === "b", `place text=${place.text("ServerScriptService/Hello")}`);
    check(r.decisions.length === 1, `bridge decisions=${r.decisions.length} ${allText(r.decisions)}`);
    check(/multi_edit \(write\) — applied/.test(r.els["chat-log"]!.textContent), `step headline: ${r.els["chat-log"]!.textContent}`);
    check(r.els["approval-prompt"]!.hidden === true, "prompt must hide after decision");
  }
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
    const throwing: ToolExecutor = async (name, args) => { if (name === "multi_edit") throw new Error("executor exploded"); return place.executor(name, args); };
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000, executor: throwing });
    r.els["chat-prompt"]!.value = "edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "throw-variant prompt not shown");
    await r.els["approval-approve"]!.dispatch("click"); await settle();
    const log = r.els["chat-log"]!.textContent;
    check(/TOOL_CALL_FAILED/.test(log) && /executor exploded/.test(log), `executor-throw diagnostic: ${log}`);
    check(!/— applied/.test(log), "executor failure reported as applied");
    check(place.writes.length === 0, "throwing executor variant recorded a place write");
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-13: Deny leaves place byte-identical, DENIED step + code visible, later read in same turn succeeds", { timeout: 30000 }, async () => {
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "keep-me" } });
  const provider = new FakeProvider([{ text: "t", toolCalls: [
    { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "keep", newText: "HAX" }] } },
    { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
  ] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
  r.els["chat-prompt"]!.value = "edit then read";
  void r.els["chat-send"]!.dispatch("click");
  assert.ok(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
  await r.els["approval-deny"]!.dispatch("click"); await settle();
  assert.equal(place.writes.length, 0);
  assert.equal(place.text("ServerScriptService/Hello"), "keep-me");
  const log = r.els["chat-log"]!.textContent;
  assert.match(log, /multi_edit \(write\) — DENIED/);
  assert.match(log, /TOOL_APPROVAL_DENIED/);
  assert.equal(r.els["approval-prompt"]!.hidden, true);
  assert.ok(place.reads.some((x) => x.toolName === "script_read"), "later read did not run");
  assert.match(log, /script_read \(read\) — applied/);
});
test("FE-14: timeout denies + late click refused stale, queued advances, empty-queue prompt stays open-refusing (OPEN-3b)", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // Bridge end-to-end: never answer within gate timeout.
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 1000 });
    r.els["chat-prompt"]!.value = "edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
    check(/\(Approve within 1s or it is denied\.\)/.test(r.els["approval-summary"]!.textContent), `countdown must equal gate 1000ms: ${r.els["approval-summary"]!.textContent}`);
    check(await until(() => /TOOL_APPROVAL_TIMEOUT/.test(r.els["chat-status"]!.textContent)), `timeout status missing: ${r.els["chat-status"]!.textContent}`);
    await settle();
    check(place.writes.length === 0, "timeout: executor ran");
    check(r.els["approval-prompt"]!.hidden === false, "empty-queue expired prompt must stay open refusing (OPEN-3b)");
    check(r.els["approval-approve"]!.disabled === true, "expired prompt approve must be disabled");
    const firstId = [...r.pending.keys()][0];
    const late = await (r.api as { approvalDecision: (id: unknown, a: unknown) => Promise<{ ok: boolean; code?: string }> }).approvalDecision(firstId, true);
    check(late.ok === false && late.code === "APPROVAL_STALE_OR_UNKNOWN", `late IPC click must be stale: ${allText(late)}`);
    check(place.writes.length === 0, "late click applied");
    // Browser-semantics late UI click: disabled button fires nothing, refusal text remains.
    await r.els["approval-approve"]!.dispatch("click"); await settle();
    check(place.writes.length === 0, "late UI click applied");
  }
  // Queued variant (scripted renderer): stale refusal on head advances to queued prompt.
  {
    const r = await makeRenderer({ approvalDecision: async (id) => id === "q1" ? { ok: false, code: "APPROVAL_STALE_OR_UNKNOWN", diagnostic: { code: "APPROVAL_STALE_OR_UNKNOWN", severity: "error", message: "stale", hint: "re-propose" } } : { ok: true } });
    r.fireApproval({ id: "q1", toolName: "multi_edit", toolClass: "write", summary: "first", timeoutMs: 30000 });
    r.fireApproval({ id: "q2", toolName: "execute_luau", toolClass: "write", summary: "second", timeoutMs: 30000 });
    await settle();
    check(/\(1 more approval\(s\) queued\)/.test(r.els["approval-summary"]!.textContent), `queued count: ${r.els["approval-summary"]!.textContent}`);
    await r.els["approval-approve"]!.dispatch("click"); await settle();
    check(/execute_luau/.test(r.els["approval-summary"]!.textContent), `queue must advance to head: ${r.els["approval-summary"]!.textContent}`);
    check(/APPROVAL_STALE_OR_UNKNOWN/.test(r.els["chat-status"]!.textContent), `stale status: ${r.els["chat-status"]!.textContent}`);
    check(r.els["approval-prompt"]!.hidden === false, "advanced prompt must be visible");
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-15: read-only UI: write DENIED + remedy hint, read applied no prompt, controls enabled, attachment retained", { timeout: 30000 }, async () => {
  const place = new StubPlace();
  const provider = new FakeProvider([{ text: "t", toolCalls: [
    { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } },
    { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
  ] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  await r.send("write then read");
  const log = r.els["chat-log"]!.textContent;
  assert.match(log, /multi_edit \(write\) — DENIED/);
  assert.match(log + r.els["chat-status"]!.textContent, /TOOL_WRITE_DENIED_READ_ONLY/);
  assert.match(log + r.els["chat-status"]!.textContent, /Switch the approval mode to approve_edits or full_auto/);
  assert.match(log + r.els["chat-status"]!.textContent, /read-only inspection/);
  assert.match(log, /script_read \(read\) — applied/);
  assert.equal(place.writes.length, 0);
  assert.equal(r.callbackCount, 0, "read-only must not prompt");
  assert.equal(r.els["approval-mode"]!.disabled, false);
  assert.match(r.els["attached-selection"]!.textContent, /ServerScriptService\/Hello/);
});

test("FE-16: full-auto UI: prompt never unhidden, callback 0, applied once with diff, unknown warn write-class", { timeout: 30000 }, async () => {
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
  const provider = new FakeProvider([{ text: "t", toolCalls: [
    { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } },
    { toolName: "mystery_tool", args: { path: "ServerScriptService/Hello" } },
  ] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "full_auto" });
  assert.equal(r.els["approval-prompt"]!.hidden, true);
  await r.send("go");
  await settle();
  assert.equal(r.els["approval-prompt"]!.hidden, true, "prompt unhidden in full-auto");
  assert.equal(r.callbackCount, 0);
  assert.equal(place.text("ServerScriptService/Hello"), "b");
  const log = r.els["chat-log"]!.textContent;
  assert.match(log, /multi_edit \(write\) — applied/);
  assert.match(log, /TOOL_UNKNOWN_TOOL_WRITE_CLASS/);
  assert.match(log, /mystery_tool \(write\) — applied/);
  assert.match(log, /edit: b/);
});

test("FE-17: mode switch between turns governs next proposal; broker-throw select reverts (mid-prompt covered INT-04/05)", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
  const provider = new FakeProvider([
    { text: "t1", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] },
    { text: "t2", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] },
  ]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  await r.send("first");
  check(/DENIED/.test(r.els["chat-log"]!.textContent), "first turn not denied in read-only");
  r.els["approval-mode"]!.value = "full_auto";
  await r.els["approval-mode"]!.dispatch("change"); await settle();
  check(r.gate.mode === "full_auto" && r.els["approval-mode"]!.value === "full_auto", `switch to full_auto failed: gate=${r.gate.mode} value=${r.els["approval-mode"]!.value}`);
  await r.send("second");
  check(place.text("ServerScriptService/Hello") === "b", `second turn not applied under full_auto: ${place.text("ServerScriptService/Hello")}`);
  check(r.callbackCount === 0, "full-auto second turn prompted");
  check(/DENIED/.test(r.els["chat-log"]!.textContent), "earlier DENIED step lost");
  check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), "attachment lost across switch");
  // (b) broker throws on change: revert with failure text (scripted renderer)
  const r2 = await makeRenderer({ snapshot: () => baseSnapshot({ approvalMode: "read_only" }), setApprovalMode: async () => { throw new Error("mode broker down"); } });
  r2.els["approval-mode"]!.value = "full_auto";
  await r2.els["approval-mode"]!.dispatch("change"); await settle();
  check(r2.els["approval-mode"]!.value === "read_only", `throwing change must revert: ${r2.els["approval-mode"]!.value}`);
  check(/Approval mode change failed/.test(r2.els["chat-status"]!.textContent), `revert text: ${r2.els["chat-status"]!.textContent}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-18: slow provider: Send disabled + Sending, 1 call, FIFO approval queue advances, send re-enabled in finally", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  let release!: (v: unknown) => void;
  const deferred = new Promise<unknown>((res) => { release = res; });
  let sendCalls = 0;
  const r = await makeRenderer({
    chatSend: async () => { sendCalls += 1; return deferred; },
    approvalDecision: async () => ({ ok: true }),
  });
  r.els["chat-prompt"]!.value = "hi";
  void r.els["chat-send"]!.dispatch("click");
  await settle();
  check(r.els["chat-send"]!.disabled === true, "Send not disabled in flight");
  check(/Sending/.test(r.els["chat-status"]!.textContent), `status: ${r.els["chat-status"]!.textContent}`);
  await r.els["chat-send"]!.dispatch("click"); await settle();
  check(sendCalls === 1, `double-click produced ${sendCalls} calls`);
  release({ providerText: "done", steps: [], diagnostics: [] });
  await settle();
  check(r.els["chat-send"]!.disabled === false, "Send not re-enabled after settle");
  r.fireApproval({ id: "1", toolName: "multi_edit", toolClass: "write", summary: "first", timeoutMs: 30000 });
  r.fireApproval({ id: "2", toolName: "execute_luau", toolClass: "write", summary: "second", timeoutMs: 30000 });
  await settle();
  check(/\(1 more approval\(s\) queued\)/.test(r.els["approval-summary"]!.textContent), `queued count: ${r.els["approval-summary"]!.textContent}`);
  await r.els["approval-approve"]!.dispatch("click"); await settle();
  check(/execute_luau/.test(r.els["approval-summary"]!.textContent), `FIFO advance: ${r.els["approval-summary"]!.textContent}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-19: fake-DOM keyboard: focusable nodes Enter/Space toggle, tabs/attrs, session picker, diagnostics, reload keeps full_auto", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const html = readFileSync(INDEX_HTML, "utf8");
  const tree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }] }];
  const r = await makeRenderer({
    explorerTree: async () => ({ tree, diagnostics: [] }),
    snapshot: () => baseSnapshot({ sessions: [{ studioId: "s1", name: "Place One" }], diagnostics: [{ code: "SOME_DIAG", severity: "warn", message: "heads up", hint: "fix it" }] }),
  });
  for (const id of ["approval-mode", "explorer-refresh", "chat-prompt", "chat-send", "approval-approve", "approval-deny", "session-picker", "refresh-button"]) {
    check(html.includes(`id="${id}"`), `index.html missing native control #${id}`);
  }
  check(/aria-live="polite"/.test(html), "chat-log aria-live missing");
  check(nodeSpans(r).length === 0, "tree should be empty before load");
  const picker = r.els["session-picker"]!;
  check(picker.children.some((c) => c.value === "s1"), `session picker options: ${picker.children.map((c) => c.textContent).join("|")}`);
  check(/SOME_DIAG/.test(r.els["diagnostics"]!.textContent) && /heads up/.test(r.els["diagnostics"]!.textContent), `diagnostics render: ${r.els["diagnostics"]!.textContent}`);
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  const hello = nodeSpans(r).find((s) => s.textContent.startsWith("Hello"))!;
  check(hello.tabIndex >= 0, `node tabIndex=${hello.tabIndex} (click-only span must fail)`);
  check(hello.getAttribute("role") === "button", `node role=${hello.getAttribute("role")}`);
  check((hello.getAttribute("aria-label") ?? "").includes("Hello"), `node aria-label=${hello.getAttribute("aria-label")}`);
  await hello.dispatch("keydown", { key: "Enter", preventDefault: () => {} }); await settle();
  check(hello.classList.contains("attached") && /ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), `Enter attach: ${r.els["attached-selection"]!.textContent}`);
  await hello.dispatch("keydown", { key: " ", preventDefault: () => {} }); await settle();
  check(!hello.classList.contains("attached"), "Space must toggle detach");
  await hello.dispatch("keydown", { key: " ", preventDefault: () => {} }); await settle();
  check(hello.classList.contains("attached"), "Space re-attach failed");
  // keyboard-triggered approval buttons (click handlers are the keyboard-native path for <button>)
  r.fireApproval({ id: "k1", toolName: "multi_edit", toolClass: "write", summary: "s", timeoutMs: 30000 });
  await settle();
  check(r.els["approval-prompt"]!.hidden === false, "approval prompt not shown for keyboard leg");
  await r.els["approval-deny"]!.dispatch("click"); await settle();
  check(r.els["approval-prompt"]!.hidden === true, "keyboard deny did not settle prompt");
  // reload renderer with gate in full_auto: snapshot re-renders full_auto, not reset
  const r2 = await makeRenderer({ snapshot: () => baseSnapshot({ approvalMode: "full_auto" }) });
  check(r2.els["approval-mode"]!.value === "full_auto", `reload reset mode: ${r2.els["approval-mode"]!.value}`);
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-20: GUI keyboard/bbox leg", { skip: "GUI-UNVERIFIED: Electron harness BLOCKED-environment locally (no display/driver); CI xvfb unverified until PR run; FE-19 fake-DOM keyboard legs do not flip this" }, async () => {});

test("FE-21: stale Hello excluded backend-side AND visibly marked not-sent in UI (World remains)", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace();
  const provider = new FakeProvider([{ text: "world only", toolCalls: [] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello", "ServerScriptService/World"]);
  // broker makes Hello read fail / wrong class at send time
  place.nodes.delete("ServerScriptService/Hello");
  await r.send("describe both");
  const input = provider.inputs[0]!;
  check(!input.selectionRefs.includes("ServerScriptService/Hello"), "backend: Hello still sent");
  check(input.selectionRefs.includes("ServerScriptService/World"), "backend: World dropped");
  const surface = r.els["chat-log"]!.textContent + " " + r.els["chat-status"]!.textContent;
  check(/Hello/.test(surface) && /SELECTION_CONTEXT_FAILED|not sent|Could not read/i.test(surface), `diagnostic must name Hello not-sent: ${surface}`);
  const attachLine = r.els["attached-selection"]!.textContent;
  const helloPresentedAsSent = /Attached to next prompt:.*ServerScriptService\/Hello/.test(attachLine);
  check(!helloPresentedAsSent, `attach line still presents Hello as attached-and-sent with no stale marking: '${attachLine}'`);
  check(/stale|removed|not sent/i.test(attachLine), `attach line must mark Hello stale/removed: '${attachLine}'`);
  check(/ServerScriptService\/World/.test(attachLine), `World must remain listed: '${attachLine}'`);
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-22: fake-DOM tree bounds: 5000 flat, 300 deep, cyclic, attach last sibling; all terminate", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const flat = Array.from({ length: 5000 }, (_, i) => ({ name: `N${i}`, className: "Folder" }));
    const r = await makeRenderer({ explorerTree: async () => ({ tree: flat, diagnostics: [] }) });
    const t0 = Date.now();
    await r.els["explorer-refresh"]!.dispatch("click"); await settle();
    check(10000 > Date.now() - t0, "5000-node leg did not terminate promptly");
    const spans = nodeSpans(r);
    check(spans.length === 5000 || /shown 5000 of 5000|5000/.test(r.els["explorer-status"]!.textContent), `flat spans=${spans.length} status=${r.els["explorer-status"]!.textContent}`);
    const last = spans.find((s) => s.textContent.startsWith("N4999"));
    check(last !== undefined, "last sibling not rendered");
    if (last) { await last.dispatch("click"); await settle(); check(/N4999/.test(r.els["attached-selection"]!.textContent), `attach last: ${r.els["attached-selection"]!.textContent}`); }
  }
  {
    let chain: Record<string, unknown> = { name: "D299", className: "Folder" };
    for (let i = 298; 0 <= i; i -= 1) chain = { name: `D${i}`, className: "Folder", children: [chain] };
    const r = await makeRenderer({ explorerTree: async () => ({ tree: [chain], diagnostics: [] }) });
    await r.els["explorer-refresh"]!.dispatch("click"); await settle();
    const spans = nodeSpans(r);
    check(spans.some((s) => s.textContent.startsWith("D299")) || /depth/.test(r.els["explorer-status"]!.textContent), `deepest D299 status=${r.els["explorer-status"]!.textContent} spans=${spans.length}`);
  }
  {
    const a: Record<string, unknown> = { name: "A", className: "Folder" };
    const b: Record<string, unknown> = { name: "B", className: "Folder", children: [a] };
    a.children = [a, b];
    const r = await makeRenderer({ explorerTree: async () => ({ tree: [a], diagnostics: [] }) });
    await r.els["explorer-refresh"]!.dispatch("click"); await settle();
    const spans = nodeSpans(r);
    check(spans.filter((s) => s.textContent.startsWith("A")).length === 1, `cyclic A rendered ${spans.filter((s) => s.textContent.startsWith("A")).length}x`);
    check(spans.filter((s) => s.textContent.startsWith("B")).length === 1, "cyclic B count wrong");
    check(/cyclic|duplicated/.test(r.els["explorer-status"]!.textContent), `cyclic notice: ${r.els["explorer-status"]!.textContent}`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-23: LIVE huge/deep real tree leg", { skip: "LIVE-UNVERIFIED: no real Studio hierarchy in this environment (missing prerequisite: Studio place); FE-22 payload legs do not flip this" }, async () => {});

test("FE-24: injection payload inert literal text, 0 payload-created elements, executor bytes byte-identical", { timeout: 30000 }, async () => {
  const ESC = String.fromCharCode(27);
  const BELL = String.fromCharCode(7);
  const RLO = String.fromCharCode(0x202e);
  const CR = String.fromCharCode(13);
  const payloadNew = "b" + ESC + "[31mRED" + BELL + RLO + "<script>alert(1)</script><img src=x onerror=pwn>" + CR + "multi_edit (write) — applied FORGED";
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
  const provider = new FakeProvider([{ text: `reply ${payloadNew}`, toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: payloadNew }] } }] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
  r.els["chat-prompt"]!.value = "edit";
  void r.els["chat-send"]!.dispatch("click");
  assert.ok(await until(() => r.els["approval-prompt"]!.hidden === false), "injection prompt not shown");
  const promptText = r.els["approval-summary"]!.textContent;
  assert.ok(!promptText.includes(ESC + "["), "ANSI escape reached prompt summary");
  assert.ok(!promptText.includes(RLO), "bidi RLO reached prompt summary");
  assert.ok(!promptText.includes(BELL), "bell reached prompt summary");
  assert.ok(promptText.includes("<script>"), "markup must render as literal text, not vanish silently");
  const promptEls = collectEls(r.els["approval-prompt"]!);
  assert.equal(promptEls.filter((e) => e.tagName === "SCRIPT" || e.tagName === "IMG").length, 0, "payload created script/img elements in prompt");
  await r.els["approval-approve"]!.dispatch("click"); await settle();
  assert.equal(place.text("ServerScriptService/Hello"), payloadNew, "executor must receive byte-identical args (display escaping must not mutate)");
  const logEls = collectEls(r.els["chat-log"]!);
  assert.equal(logEls.filter((e) => e.tagName === "SCRIPT" || e.tagName === "IMG").length, 0, "payload created script/img elements in log");
  const logText = r.els["chat-log"]!.textContent;
  assert.ok(!logText.includes(ESC + "[") && !logText.includes(RLO), "ANSI/bidi reached chat log verbatim");
  const stepHeads = findEls(r.els["chat-log"]!, (e) => e.tagName === "STRONG").map((e) => e.textContent);
  assert.equal(stepHeads.filter((h) => h.includes("— applied")).length, 1, `forged applied line created extra step entries: ${stepHeads.join("|")}`);
});

test("FE-25: invisible-only prompts refused exactly, stub 0 calls, text+attachment retained, real prompt then sends", { timeout: 30000 }, async () => {
  const place = new StubPlace();
  const provider = new FakeProvider([{ text: "real answer", toolCalls: [] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  const variants = ["   ", "\n\t", String.fromCharCode(0x200b), String.fromCharCode(0xfeff, 0x200b), String.fromCharCode(0, 1, 31)];
  for (const v of variants) {
    const before = provider.inputs.length;
    r.els["chat-prompt"]!.value = v;
    await r.els["chat-send"]!.dispatch("click"); await settle();
    assert.equal(r.els["chat-status"]!.textContent, "Write a prompt first.", `variant ${JSON.stringify(v)} status=${r.els["chat-status"]!.textContent}`);
    assert.equal(provider.inputs.length, before, `variant ${JSON.stringify(v)} reached provider`);
    assert.equal(r.els["chat-prompt"]!.value, v, "prompt text must be retained");
    assert.match(r.els["attached-selection"]!.textContent, /ServerScriptService\/Hello/);
  }
  await r.send("a real prompt");
  assert.equal(provider.inputs[0]?.prompt, "a real prompt");
  assert.match(r.els["chat-log"]!.textContent, /real answer/);
});

test("FE-26: oversize UI legs: 1M prompt whole-or-named; 1Mi diff prompt states true size with visible cap marker", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "big ok", toolCalls: [] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
    const big = "x".repeat(1_000_000);
    const t0 = Date.now();
    await r.send(big);
    check(10000 > Date.now() - t0, "1M prompt hung UI leg");
    const len = provider.inputs[0]?.prompt.length ?? -1;
    check(len === 1_000_000 || /1000000|too large|too long/i.test(r.els["chat-status"]!.textContent), `1M prompt len=${len} status=${r.els["chat-status"]!.textContent.slice(0, 200)}`);
  }
  {
    const oldBig = "a".repeat(1_000_000);
    const newBig = "b".repeat(1_000_000);
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: oldBig } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: oldBig, newText: newBig }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 10000 });
    r.els["chat-prompt"]!.value = "big edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false, 10000), "1Mi diff prompt never shown");
    const summary = r.els["approval-summary"]!.textContent;
    check(summary.includes("1000000"), `diff prompt must state measured size: ${summary.slice(0, 300)}`);
    check(/truncated|cap|showing/.test(summary), `display cap must be visibly marked: ${summary.slice(-300)}`);
    check(place.writes.length === 0, "1Mi diff applied before decision");
    await r.els["approval-deny"]!.dispatch("click"); await settle();
    check(place.text("ServerScriptService/Hello") === oldBig, "deny mutated 1Mi place");
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("FE-27: emptied-sources sequence retracts tree/label/diagnostic surfaces; settled turn leaves no decidable prompt", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const tree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }] }];
  let treeImpl: () => unknown = async () => ({ tree, diagnostics: [] });
  let snap = baseSnapshot({ providerId: "spawn-claude-code", providerLabel: "Claude Code", providerProbeOk: true, approvalMode: "read_only", diagnostics: [{ code: "OLD_DIAG", severity: "error", message: "old problem", hint: "fix" }] });
  const r = await makeRenderer({ snapshot: () => snap, explorerTree: async () => treeImpl() });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  await nodeSpans(r)[1]!.dispatch("click"); await settle();
  check(nodeSpans(r).length > 0, "setup: tree not populated");
  treeImpl = async () => ({ tree: [], diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(nodeSpans(r).length === 0 && r.els["explorer-tree"]!.textContent.includes("No Explorer tree reported (open a place in Studio, then load again)."), `empty reload: ${r.els["explorer-tree"]!.textContent}`);
  check(r.els["explorer-status"]!.textContent.includes("No Explorer tree reported"), `empty status: ${r.els["explorer-status"]!.textContent}`);
  check(r.els["attached-selection"]!.textContent === "No Explorer selection attached.", `empty reload attach: ${r.els["attached-selection"]!.textContent}`);
  treeImpl = async () => ({ tree, diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(nodeSpans(r).length > 0, "repopulate failed");
  treeImpl = async () => { throw new Error("reload exploded"); };
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(/Explorer load failed/.test(r.els["explorer-status"]!.textContent), `throwing reload status: ${r.els["explorer-status"]!.textContent}`);
  check(nodeSpans(r).length === 0, "throwing reload: stale nodes still current");
  snap = baseSnapshot({ providerId: null, providerLabel: "No chat provider configured", providerProbeOk: null, approvalMode: "read_only", diagnostics: [] });
  await r.els["refresh-button"]!.dispatch("click"); await settle();
  const label = r.els["provider-label"]!.textContent;
  check(label.includes("No chat provider configured") && !label.includes("Claude Code"), `no-provider label: ${label}`);
  check(!r.els["diagnostics"]!.textContent.includes("OLD_DIAG"), "stale diagnostic survived empty snapshot");
  check(r.els["approval-prompt"]!.hidden === true, "decidable prompt survives settle");
  const allText = collectEls(r.els["chat-log"]!).map((e) => e.textContent).join(" ") + r.els["diagnostics"]!.textContent + label;
  check(!allText.includes("n/a"), "visible 'n/a' placeholder");
  assert.deepEqual(failures, [], failures.join("; "));
});
// =================================================================== INT
test("INT-01: prompt->attach->diff->approve->applied-visible-in-stub-place end-to-end", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "local a = 1" } });
  const provider = new FakeProvider([{ text: "making your edit", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a = 1", newText: "a = 2" }] } }] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  r.els["chat-prompt"]!.value = "change a to 2";
  void r.els["chat-send"]!.dispatch("click");
  check(await until(() => provider.inputs.length > 0), "provider never received prompt");
  const input = provider.inputs[0];
  check(input !== undefined && input.prompt === "change a to 2" && input.selectionRefs.includes("ServerScriptService/Hello") && input.contextText.includes("a = 1"), `provider context: ${allText(input)}`);
  check(await until(() => r.els["approval-prompt"]!.hidden === false), "diff prompt never shown");
  check(/ServerScriptService\/Hello/.test(r.els["approval-summary"]!.textContent) && /a = 2/.test(r.els["approval-summary"]!.textContent), `diff before write: ${r.els["approval-summary"]!.textContent}`);
  check(place.text("ServerScriptService/Hello") === "local a = 1" && place.writes.length === 0, "place changed during wait");
  await r.els["approval-approve"]!.dispatch("click"); await settle();
  check(place.text("ServerScriptService/Hello") === "local a = 2", `re-read shows approved text: ${place.text("ServerScriptService/Hello")}`);
  check(place.writes.length === 1, `writes=${place.writes.length}`);
  check(/multi_edit \(write\) — applied/.test(r.els["chat-log"]!.textContent), `step applied: ${r.els["chat-log"]!.textContent}`);
  check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), "attachment lost after turn");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-02: deny end-to-end: place byte-identical, DENIED step, later read succeeds", { timeout: 30000 }, async () => {
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "keep-me" } });
  const provider = new FakeProvider([{ text: "t", toolCalls: [
    { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "keep", newText: "HAX" }] } },
    { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
  ] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  r.els["chat-prompt"]!.value = "edit then read";
  void r.els["chat-send"]!.dispatch("click");
  assert.ok(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
  await r.els["approval-deny"]!.dispatch("click"); await settle();
  assert.equal(place.writes.length, 0);
  assert.equal(place.text("ServerScriptService/Hello"), "keep-me");
  assert.match(r.els["chat-log"]!.textContent, /multi_edit \(write\) — DENIED/);
  assert.match(r.els["chat-log"]!.textContent, /TOOL_APPROVAL_DENIED/);
  assert.equal(r.els["approval-prompt"]!.hidden, true);
  assert.match(r.els["chat-log"]!.textContent, /script_read \(read\) — applied/);
});

test("INT-03: read-only end-to-end chat + HTTP variant both refuse write, read flows, mode control enabled", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace();
  const before = place.text("ServerScriptService/Hello");
  const provider = new FakeProvider([{ text: "t", toolCalls: [
    { toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "HAX" }] } },
    { toolName: "script_read", args: { path: "ServerScriptService/Hello" } },
  ] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  await r.send("write then read");
  check(place.writes.length === 0 && place.text("ServerScriptService/Hello") === before, "chat read-only write leaked");
  check(/TOOL_WRITE_DENIED_READ_ONLY/.test(r.els["chat-log"]!.textContent + r.els["chat-status"]!.textContent), `chat remedy: ${r.els["chat-log"]!.textContent}`);
  check(/script_read \(read\) — applied/.test(r.els["chat-log"]!.textContent), "chat read did not execute");
  check(r.callbackCount === 0, "read-only prompted");
  check(r.els["approval-mode"]!.disabled === false, "mode control disabled");
  const broker = new StudioMcpBroker({ command: process.execPath, args: [STUB_SERVER], env: { ...process.env }, requestTimeoutMs: 3000 });
  try {
    await broker.start();
    const http = await startBrokerHttpServer(broker, { approvalMode: "read_only" });
    closedPorts.add(http.port);
    try {
      const res = await fetch(`http://127.0.0.1:${http.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "multi_edit", arguments: { path: "x", edits: [] } }) });
      const body = await res.json() as { error?: { code?: string } };
      check(res.status === 403 && body.error?.code === "TOOL_WRITE_DENIED_READ_ONLY", `HTTP variant: ${res.status} ${body.error?.code}`);
      const readRes = await fetch(`http://127.0.0.1:${http.port}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "script_read", arguments: { path: "x" } }) });
      check(readRes.status === 200, `HTTP read variant: ${readRes.status}`);
    } finally { await http.close(); }
    check(await portFree(http.port), "INT-03 HTTP port not released");
  } finally { await broker.stop(); }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-04: mid-prompt switch to read_only BEFORE apply: prompt open-refusing, Approve refused at apply time (TOOL_WRITE_DENIED_READ_ONLY, executor 0) / Deny unchanged [BF-TEET F-1 revised; supersedes captured-mode]", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  async function leg(answerApprove: boolean): Promise<{ place: StubPlace; writes: number; promptVisibleAfterSwitch: boolean }> {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "INT04" }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
    r.els["chat-prompt"]!.value = "edit";
    void r.els["chat-send"]!.dispatch("click");
    assert.ok(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
    r.els["approval-mode"]!.value = "read_only";
    await r.els["approval-mode"]!.dispatch("change"); await settle();
    const visible = r.els["approval-prompt"]!.hidden === false;
    check(place.writes.length === 0, `leg approve=${answerApprove}: switch auto-applied/-denied execution`);
    if (answerApprove) await r.els["approval-approve"]!.dispatch("click");
    else await r.els["approval-deny"]!.dispatch("click");
    await settle();
    await until(() => r.els["chat-send"]!.disabled === false);
    const surface = r.els["chat-log"]!.textContent + " " + r.els["chat-status"]!.textContent + " " + r.els["approval-summary"]!.textContent;
    if (answerApprove) check(surface.indexOf("TOOL_WRITE_DENIED_READ_ONLY") >= 0, "leg A: read_only switch refusal exact code must surface in UI (log/status/prompt summary), surface=" + surface.slice(0, 600));
    if (answerApprove) check(r.els["approval-prompt"]!.hidden === false && r.els["approval-approve"]!.disabled === true && r.els["approval-deny"]!.disabled === true, "leg A: prompt must stay open-refusing after read_only switch (visible, both buttons disabled)");
    return { place, writes: place.writes.length, promptVisibleAfterSwitch: visible };
  }
  const a = await leg(true);
  check(a.promptVisibleAfterSwitch, "leg A: pending prompt must stay visible/decidable after switch to read_only");
  check(a.writes === 0 && a.place.text("ServerScriptService/Hello") === "a", "leg A: Approve after read_only switch must apply-time refuse (executor 0, text unchanged) writes=" + a.writes + " text=" + a.place.text("ServerScriptService/Hello"));
  const b = await leg(false);
  check(b.promptVisibleAfterSwitch, "leg B: pending prompt must stay visible after switch");
  check(b.writes === 0 && b.place.text("ServerScriptService/Hello") === "a", `leg B: Deny must leave place unchanged (writes=${b.writes})`);
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-05: mid-prompt switch to full_auto: switch alone neither applies nor cancels; Approve applies once; next proposal no prompt", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
  const provider = new FakeProvider([
    { text: "t1", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "first" }] } }] },
    { text: "t2", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "first", newText: "second" }] } }] },
  ]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
  r.els["chat-prompt"]!.value = "edit";
  void r.els["chat-send"]!.dispatch("click");
  check(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
  const cbBefore = r.callbackCount;
  r.els["approval-mode"]!.value = "full_auto";
  await r.els["approval-mode"]!.dispatch("change"); await settle();
  check(r.els["approval-prompt"]!.hidden === false, "pending prompt cancelled by full_auto switch");
  check(place.writes.length === 0, "full_auto switch auto-applied pending");
  await r.els["approval-approve"]!.dispatch("click"); await settle();
  check(place.writes.length === 1 && place.text("ServerScriptService/Hello") === "first", `Approve must apply pending once (writes=${place.writes.length}, text=${place.text("ServerScriptService/Hello")})`);
  const cbAfterApprove = r.callbackCount;
  await r.send("second edit");
  check(place.text("ServerScriptService/Hello") === "second", `next full_auto proposal not applied: ${place.text("ServerScriptService/Hello")}`);
  check(r.callbackCount === cbAfterApprove && cbBefore === 1, `next proposal prompted in full_auto (callbacks=${r.callbackCount})`);
  check(r.els["approval-prompt"]!.hidden === true, "prompt visible after full_auto turn");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-06: provider switch between prompts: B answers second, label+mode+attachment unchanged, no silent fallback", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace();
  const providerA = new FakeProvider([{ text: "from-A", toolCalls: [] }]);
  const providerB = new FakeProvider([{ text: "from-B", toolCalls: [] }]);
  (providerB as unknown as { id: string }).id = "spawn-codex";
  const providerRef: { current: AgentProvider } = { current: providerA };
  const r = await makeBridgeRenderer({ providerRef, place, mode: "approve_edits" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  await r.send("first prompt");
  check(providerA.inputs.length === 1 && providerA.inputs[0]?.prompt === "first prompt", "A did not answer first prompt");
  check(/from-A/.test(r.els["chat-log"]!.textContent), "A reply not shown");
  const attachedBefore = r.els["attached-selection"]!.textContent;
  providerRef.current = providerB;
  await r.els["refresh-button"]!.dispatch("click"); await settle();
  check(r.els["provider-label"]!.textContent.includes("Codex"), `label must name B: ${r.els["provider-label"]!.textContent}`);
  check(r.els["approval-mode"]!.value === "approve_edits", `approval mode changed across provider switch: ${r.els["approval-mode"]!.value}`);
  check(r.els["attached-selection"]!.textContent === attachedBefore, "attachment changed across provider switch");
  await r.send("second prompt");
  check(providerB.inputs.length === 1 && providerB.inputs[0]?.prompt === "second prompt", "B did not answer second prompt (silent fallback to A?)");
  check(/from-B/.test(r.els["chat-log"]!.textContent), "B reply not shown");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-07: provider switch mid-flight keeps owner; pending approval bound to original proposal across provider switch", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  {
    const place = new StubPlace();
    let release!: (v: { text: string; toolCalls: never[] }) => void;
    const slowA: AgentProvider = { id: "spawn-claude-code", probe: async () => ({ ok: true, message: "ok" }), proposeTurn: () => new Promise((res) => { release = res; }) };
    const providerB = new FakeProvider([{ text: "from-B-next", toolCalls: [] }]);
    const providerRef: { current: AgentProvider } = { current: slowA };
    const r = await makeBridgeRenderer({ providerRef, place, mode: "read_only" });
    r.els["chat-prompt"]!.value = "slow";
    void r.els["chat-send"]!.dispatch("click");
    await settle();
    providerRef.current = providerB;
    await r.els["refresh-button"]!.dispatch("click"); await settle();
    release({ text: "from-A-inflight", toolCalls: [] });
    await settle();
    check(/from-A-inflight/.test(r.els["chat-log"]!.textContent), `in-flight reply misattributed to B: ${r.els["chat-log"]!.textContent}`);
    await r.send("next prompt");
    check(providerB.inputs.length === 1 && /from-B-next/.test(r.els["chat-log"]!.textContent), "next prompt did not go to B");
  }
  {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
    const providerA = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "orig" }] } }] }]);
    const providerB = new FakeProvider([{ text: "B-unused", toolCalls: [] }]);
    const providerRef: { current: AgentProvider } = { current: providerA };
    const r = await makeBridgeRenderer({ providerRef, place, mode: "approve_edits", gateTimeoutMs: 5000 });
    r.els["chat-prompt"]!.value = "edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "leg B prompt not shown");
    providerRef.current = providerB;
    await r.els["refresh-button"]!.dispatch("click"); await settle();
    await r.els["approval-approve"]!.dispatch("click"); await settle();
    check(place.writes.length === 1 && place.text("ServerScriptService/Hello") === "orig", `leg B Approve must apply original proposal once (writes=${place.writes.length})`);
    check(providerB.inputs.length === 0, "leg B: B received the in-flight prompt");
  }
  assert.deepEqual(failures, [], failures.join("; "));
});
test("INT-08: CLI taxonomy via chatSend (missing/nonzero/hang/killed/signed-out) structured in chat, lock released, good prompt succeeds", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const dir = trackTmp();
  const cmd = makeFakeCli(dir);
  const place = new StubPlace();
  const providerRef: { current: AgentProvider } = { current: cliProvider(cmd, dir, "success", { timeoutMs: 400 }) };
  const r = await makeBridgeRenderer({ providerRef, place, mode: "full_auto" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  const legs: { label: string; provider: AgentProvider; expect: RegExp }[] = [
    { label: "missing", provider: new SpawnCliProvider({ kind: "claude_code", command: join(dir, "absent-xyz") }), expect: /PROVIDER_TURN_FAILED|ENOENT|Could not run|spawn/i },
    { label: "nonzero", provider: cliProvider(cmd, dir, "nonzero", { timeoutMs: 4000 }), expect: /boom42|exited 3/ },
    { label: "hang", provider: cliProvider(cmd, dir, "hang", { timeoutMs: 400 }), expect: /timed out after 400ms/ },
    { label: "killed-selfterm", provider: cliProvider(cmd, dir, "selfterm", { timeoutMs: 4000 }), expect: /SIGTERM|signal/ },
    { label: "signedout", provider: cliProvider(cmd, dir, "signedout", { timeoutMs: 4000 }), expect: /[Nn]ot logged in|401|authentication/ },
  ];
  for (const leg of legs) {
    providerRef.current = leg.provider;
    const logBefore = r.els["chat-log"]!.textContent.length;
    await r.send(`try ${leg.label}`);
    readPidFile(join(dir, "pid.txt"));
    const surface = r.els["chat-status"]!.textContent + " " + r.els["chat-log"]!.textContent.slice(logBefore);
    check(leg.expect.test(surface), `${leg.label}: chat surface missing structured cause ${leg.expect}: status='${r.els["chat-status"]!.textContent}' logTail='${r.els["chat-log"]!.textContent.slice(logBefore).slice(0, 300)}'`);
    check(!/partial reply/.test(r.els["chat-log"]!.textContent), `${leg.label}: partial pre-kill output shown`);
    check(place.writes.length === 0, `${leg.label}: executor write ran`);
    check(r.els["chat-send"]!.disabled === false, `${leg.label}: Send not re-enabled`);
    check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), `${leg.label}: attachment lost`);
    providerRef.current = new FakeProvider([{ text: `good-after-${leg.label}`, toolCalls: [] }]);
    await r.send("good prompt");
    check(r.els["chat-log"]!.textContent.includes(`good-after-${leg.label}`), `${leg.label}: following good prompt failed (lock not released)`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-09: endpoint taxonomy via chatSend: refused/DNS/TLS/badURL/429/503/401/500/malformed/drip/model legs + inside-deadline contrast", { timeout: 120000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  interface Leg { label: string; provider: AgentProvider; expect: RegExp; requests?: number; stub?: { close: () => Promise<void>; requests: StubRequest[] } }
  const legs: Leg[] = [];
  {
    const tmp = await startStub((_q, res) => sendJson(res, 200, {}));
    const port = tmp.port;
    await tmp.close();
    legs.push({ label: "refused", provider: oai(`http://127.0.0.1:${port}/v1`, { timeoutMs: 2000 }), expect: /Could not reach|127\.0\.0\.1/ });
  }
  const dnsFetch: FetchLike = async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND stub.invalid"), { code: "ENOTFOUND" }); };
  legs.push({ label: "dns", provider: oai("http://stub.invalid/v1", { fetchImpl: dnsFetch }), expect: /DNS/ });
  const tlsFetch: FetchLike = async () => { throw Object.assign(new Error("self-signed certificate CERT_ERR"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }); };
  legs.push({ label: "tls", provider: oai("https://127.0.0.1:9/v1", { fetchImpl: tlsFetch }), expect: /TLS|certificate/i });
  legs.push({ label: "badurl", provider: oai("not-a-valid-url"), expect: /Invalid base URL/i });
  for (const [label, status, headers, re] of [
    ["429-ra", 429, { "retry-after": "7" } as Record<string, string>, /429.*7|Retry-After: 7/],
    ["429-plain", 429, {} as Record<string, string>, /429/],
    ["503-ra", 503, { "retry-after": "3" } as Record<string, string>, /503.*3|Retry-After: 3/],
    ["401", 401, {} as Record<string, string>, /401/],
    ["500", 500, {} as Record<string, string>, /500/],
  ] as const) {
    const stub = await startStub((_q, res) => sendJson(res, status, { error: "x" }, headers));
    legs.push({ label, provider: oai(stub.baseUrl), expect: re, requests: 1, stub });
  }
  {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("garbage not json"); }));
    legs.push({ label: "malformed", provider: oai(stub.baseUrl), expect: /PROVIDER_TURN_FAILED|BAD_RESPONSE|non-JSON/i, stub });
  }
  {
    const stub = await startStub((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) { sendJson(res, 200, { data: [{ id: "real-model" }] }); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"choices":[{"message":{"content":"partial');
      const dripTimer = trackTimer(setTimeout(() => { try { res.end('"}]}'); } catch { /* client aborted */ } }, 5000));
      req.on("close", () => clearTimeout(dripTimer));
      res.on("close", () => clearTimeout(dripTimer));
    });
    legs.push({ label: "slow-drip", provider: oai(stub.baseUrl, { timeoutMs: 300 }), expect: /timed out after 300ms/, stub });
  }
  {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, 200, chatOk("hi"))));
    legs.push({ label: "empty-model", provider: new OpenAiCompatibleProvider({ baseUrl: stub.baseUrl, apiKey: KEY, model: "" }), expect: /MADBLOX_PROVIDER_MODEL/, stub });
    const stub2 = await startStub(modelsPlusChat(["real-model"], (res) => sendJson(res, 200, chatOk("hi"))));
    legs.push({ label: "unoffered-model", provider: oai(stub2.baseUrl, { model: "nope-model" }), expect: /nope-model.*not offered|does not offer/i, stub: stub2 });
  }
  for (const leg of legs) {
    const place = new StubPlace();
    const providerRef: { current: AgentProvider } = { current: leg.provider };
    const r = await makeBridgeRenderer({ providerRef, place, mode: "full_auto" });
    await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
    await r.send("taxonomy probe");
    const surface = r.els["chat-status"]!.textContent + " " + r.els["chat-log"]!.textContent;
    check(leg.expect.test(surface), `${leg.label}: surface !~ ${leg.expect}: status='${r.els["chat-status"]!.textContent.slice(0, 300)}'`);
    check(!surface.includes(KEY), `${leg.label}: key leaked to chat surface`);
    check(place.writes.length === 0, `${leg.label}: executor write ran`);
    check(r.els["chat-send"]!.disabled === false, `${leg.label}: Send not re-enabled`);
    check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), `${leg.label}: attachment lost`);
    if (leg.requests !== undefined && leg.stub) check(leg.stub.requests.length === leg.requests, `${leg.label}: requests=${leg.stub.requests.length} expected ${leg.requests}`);
    if (leg.stub) await leg.stub.close();
  }
  {
    const stub = await startStub(modelsPlusChat(["real-model"], (res) => { trackTimer(setTimeout(() => sendJson(res, 200, chatOk("inside deadline")), 100)); }));
    const place = new StubPlace();
    const providerRef: { current: AgentProvider } = { current: oai(stub.baseUrl, { timeoutMs: 2000 }) };
    const r = await makeBridgeRenderer({ providerRef, place, mode: "full_auto" });
    await r.send("contrast");
    check(r.els["chat-log"]!.textContent.includes("inside deadline"), `contrast: ${r.els["chat-log"]!.textContent} status=${r.els["chat-status"]!.textContent}`);
    await stub.close();
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-10: deleted/renamed/recreated Hello excluded backend-side AND visibly marked stale in UI; World sent", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const mutations: { label: string; mutate: (p: StubPlace) => void }[] = [
    { label: "deleted", mutate: (p) => { p.nodes.delete("ServerScriptService/Hello"); } },
    { label: "renamed", mutate: (p) => { const n = p.nodes.get("ServerScriptService/Hello")!; p.nodes.delete("ServerScriptService/Hello"); p.nodes.set("ServerScriptService/HelloRenamed", n); } },
    { label: "recreated-modulescript", mutate: (p) => { p.nodes.set("ServerScriptService/Hello", { className: "ModuleScript", text: "local wrong = true" }); } },
  ];
  for (const m of mutations) {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "world only", toolCalls: [] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
    await r.loadTreeAndAttach(["ServerScriptService/Hello", "ServerScriptService/World"]);
    m.mutate(place);
    await r.send("describe selection");
    const input = provider.inputs[0];
    check(input !== undefined && !input.selectionRefs.includes("ServerScriptService/Hello"), `${m.label}: Hello still in selectionRefs ${allText(input?.selectionRefs)}`);
    check(input !== undefined && input.selectionRefs.includes("ServerScriptService/World") && !input.contextText.includes("wrong = true"), `${m.label}: World/wrong-node context wrong: ${allText(input)}`);
    const surface = r.els["chat-log"]!.textContent + " " + r.els["chat-status"]!.textContent;
    check(/Hello/.test(surface) && /SELECTION_CONTEXT_FAILED|Could not read|not sent/i.test(surface), `${m.label}: UI diagnostic must name Hello not-sent: ${surface.slice(0, 300)}`);
    const attachLine = r.els["attached-selection"]!.textContent;
    check(/ServerScriptService\/World/.test(attachLine), `${m.label}: World must remain in attach line: '${attachLine}'`);
    check(!/Attached to next prompt:.*ServerScriptService\/Hello/.test(attachLine) || /stale|removed|not sent/i.test(attachLine), `${m.label}: attach line still presents Hello as sent without stale marking: '${attachLine}'`);
    check(/stale|removed|not sent/i.test(attachLine), `${m.label}: attach line must mark Hello stale/removed: '${attachLine}'`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-11: concurrent sends (double-click/Enter/programmatic/second window) exactly 1 provider call; lock released after settle", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  let calls = 0;
  let release!: () => void;
  const blocker = new Promise<void>((res) => { release = res; });
  const slow: AgentProvider = { id: "fake-slow", probe: async () => ({ ok: true, message: "ok" }), proposeTurn: async () => { calls += 1; await blocker; return { text: "slow reply", toolCalls: [] }; } };
  const place = new StubPlace();
  const providerRef: { current: AgentProvider } = { current: slow };
  const r = await makeBridgeRenderer({ providerRef, place, mode: "read_only" });
  const r2 = await makeBridgeRenderer({ providerRef, place, mode: "read_only" });
  r.els["chat-prompt"]!.value = "first";
  void r.els["chat-send"]!.dispatch("click");
  await settle();
  check(calls === 1, `setup calls=${calls}`);
  check(r.els["chat-send"]!.disabled === true, "Send not disabled in flight");
  await r.els["chat-send"]!.dispatch("click"); await settle();
  check(calls === 1, "double-click reached provider");
  await r.els["chat-prompt"]!.dispatch("keydown", { key: "Enter" }); await settle();
  check(calls === 1, "Enter in prompt reached provider");
  const prog = await (r.api as { chatSend: (p: unknown) => Promise<{ diagnostics: { code: string }[] }> }).chatSend({ prompt: "programmatic", selection: [] });
  check(calls === 1 && prog.diagnostics.some((d) => d.code === "CHAT_TURN_IN_PROGRESS"), `programmatic bypass: calls=${calls} diags=${allText(prog.diagnostics)}`);
  const secondWindow = await (r2.api as { chatSend: (p: unknown) => Promise<{ diagnostics: { code: string }[] }> }).chatSend({ prompt: "second window", selection: [] });
  check(calls === 1 && secondWindow.diagnostics.some((d) => d.code === "CHAT_TURN_IN_PROGRESS"), `second window: calls=${calls} diags=${allText(secondWindow.diagnostics)}`);
  release();
  await settle(8);
  check((r.els["chat-log"]!.textContent.match(/slow reply/g) ?? []).length === 1, `interleaved/duplicated log: ${r.els["chat-log"]!.textContent}`);
  check(r.els["chat-send"]!.disabled === false, "Send not re-enabled after settle");
  providerRef.current = new FakeProvider([{ text: "after lock", toolCalls: [] }]);
  await r.send("again");
  check(r.els["chat-log"]!.textContent.includes("after lock"), "send after settle failed (lock not released)");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-12: timeout/late-click/after-settle/race-loop: exactly one outcome per id, never applied late", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  // (a)+(b) bridge timeout then late approve
  {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: "b" }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 1000 });
    r.els["chat-prompt"]!.value = "edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false), "(a) prompt not shown");
    check(/\(Approve within 1s/.test(r.els["approval-summary"]!.textContent), `(a) countdown != gate timeout: ${r.els["approval-summary"]!.textContent}`);
    check(await until(() => /TOOL_APPROVAL_TIMEOUT/.test(r.els["chat-status"]!.textContent)), "(a) timeout not surfaced");
    await settle();
    check(place.writes.length === 0 && place.text("ServerScriptService/Hello") === "a", "(a) timeout applied");
    check(r.els["approval-prompt"]!.hidden === false, "(a) empty-queue prompt must stay open refusing (OPEN-3b)");
    const id = [...r.pending.keys()][0];
    const late = await (r.api as { approvalDecision: (i: unknown, a: unknown) => Promise<{ ok: boolean; code?: string }> }).approvalDecision(id, true);
    check(late.ok === false && late.code === "APPROVAL_STALE_OR_UNKNOWN", `(b) late approve: ${allText(late)}`);
    check(place.writes.length === 0, "(b) late approve applied");
  }
  // (c) approve after turn settled (text-only turn, old id reused)
  {
    const place = new StubPlace();
    const providerRef: { current: AgentProvider } = { current: new FakeProvider([{ text: "plain", toolCalls: [] }]) };
    const r = await makeBridgeRenderer({ providerRef, place, mode: "approve_edits", gateTimeoutMs: 1000 });
    await r.send("plain question");
    check(r.els["approval-prompt"]!.hidden === true, "(c) no prompt expected on text-only turn");
    const late = await (r.api as { approvalDecision: (i: unknown, a: unknown) => Promise<{ ok: boolean; code?: string }> }).approvalDecision("never-existed", true);
    check(late.ok === false && late.code === "APPROVAL_STALE_OR_UNKNOWN", `(c) after-settle approve: ${allText(late)}`);
    check(place.writes.length === 0, "(c) applied after settle");
  }
  // (d) same-tick race loop at gate level
  for (let i = 0; 10 > i; i += 1) {
    const delay = i % 2 === 0 ? 5 : 45;
    let applied = 0;
    const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 30, approve: () => new Promise<boolean>((res) => { trackTimer(setTimeout(() => res(true), delay)); }) });
    const d = await gate.decide("multi_edit", { path: "x" });
    if (d.allowed) applied += 1;
    check(d.allowed === (5 === delay), `(d) iter ${i} delay=${delay} allowed=${d.allowed}`);
    await sleep(delay + 30);
    check(applied === (d.allowed ? 1 : 0), `(d) iter ${i}: late resolution changed outcome`);
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-13: UNVERIFIED-HARNESS external-edit stale leg", { skip: "UNVERIFIED-HARNESS: missing second-client/generation channel exposing place state at apply time; BE-20/INT-01 passes do not flip this" }, async () => {});
test("INT-14: LIVE demo approve leg", { skip: "LIVE-UNVERIFIED: no real Studio place + real companion/provider in this environment (missing prerequisite: signed-in provider + Studio demo); INT-01 stub pre-leg does not flip this" }, async () => {});
test("INT-15: LIVE deny variant leg", { skip: "LIVE-UNVERIFIED: same missing live Studio session as INT-14 (BLOCKED with INT-14)" }, async () => {});
test("INT-16: oversize end-to-end: 1Mi prompt whole, 1Mi attached read refused-by-name, 1Mi diff size stated", { timeout: 90000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const big = "z".repeat(1_000_000);
  {
    const place = new StubPlace();
    const provider = new FakeProvider([{ text: "ok", toolCalls: [] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
    await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
    const t0 = Date.now();
    await r.send(big);
    check(10000 > Date.now() - t0, "(a) hung");
    const len = provider.inputs[0]?.prompt.length ?? -1;
    check(len === 1_000_000 || /1000000|too large/i.test(r.els["chat-status"]!.textContent), `(a) len=${len} status=${r.els["chat-status"]!.textContent.slice(0, 200)}`);
    check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), "(a) attachment lost");
  }
  {
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: big } });
    const provider = new FakeProvider([{ text: "contextless ok", toolCalls: [] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "read_only" });
    await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
    await r.send("describe the huge script");
    const input = provider.inputs[0];
    const surface = r.els["chat-log"]!.textContent + " " + r.els["chat-status"]!.textContent;
    const deliveredWhole = input !== undefined && input.contextText.length >= 1_000_000;
    const refusedNamed = /SELECTION_CONTEXT_TOO_LARGE/.test(surface) && /100000/.test(surface);
    check(input !== undefined && (deliveredWhole || refusedNamed), `(b) neither whole nor refused-by-name: surface=${surface.slice(0, 400)}`);
    check(input !== undefined && !deliveredWhole && input.contextText.length < 1_000_000 && !input.selectionRefs.includes("ServerScriptService/Hello"), "(b) oversize context silently truncated into prompt");
    check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), "(b) attachment lost on refusal");
  }
  {
    const oldBig = "a".repeat(1_000_000);
    const newBig = "b".repeat(1_000_000);
    const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: oldBig } });
    const provider = new FakeProvider([{ text: "t", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: oldBig, newText: newBig }] } }] }]);
    const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 10000 });
    r.els["chat-prompt"]!.value = "big edit";
    void r.els["chat-send"]!.dispatch("click");
    check(await until(() => r.els["approval-prompt"]!.hidden === false, 10000), "(c) prompt never shown");
    const summary = r.els["approval-summary"]!.textContent;
    check(summary.includes("1000000") && /truncated|cap|showing/.test(summary), `(c) size/cap not stated truthfully: ${summary.slice(0, 200)}...${summary.slice(-200)}`);
    await r.els["approval-deny"]!.dispatch("click"); await settle();
    check(place.text("ServerScriptService/Hello") === oldBig, "(c) deny mutated place");
  }
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-17: emptied-sources end-to-end retracts tree/provider/diagnostic; settled turn leaves no decidable prompt", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const tree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }] }];
  let treeImpl: () => unknown = async () => ({ tree, diagnostics: [] });
  let snap = baseSnapshot({ providerId: "spawn-claude-code", providerLabel: "Claude Code", providerProbeOk: true, approvalMode: "approve_edits", diagnostics: [{ code: "OLD_DIAG", severity: "error", message: "old turn diagnostic", hint: "fix" }] });
  const r = await makeRenderer({ snapshot: () => snap, explorerTree: async () => treeImpl() });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(nodeSpans(r).length > 0, "setup tree empty");
  treeImpl = async () => ({ tree: [], diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(nodeSpans(r).length === 0 && r.els["explorer-tree"]!.textContent.includes("No Explorer tree reported (open a place in Studio, then load again)."), `empty retract: ${r.els["explorer-tree"]!.textContent}`);
  treeImpl = async () => ({ tree, diagnostics: [] });
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  await nodeSpans(r)[1]!.dispatch("click"); await settle();
  treeImpl = async () => { throw new Error("broker gone"); };
  await r.els["explorer-refresh"]!.dispatch("click"); await settle();
  check(nodeSpans(r).length === 0 && /Explorer load failed/.test(r.els["explorer-status"]!.textContent), `throwing retract: ${r.els["explorer-status"]!.textContent}`);
  // answered approval turn settles: prompt from scripted broker, approve ok -> hidden, no live id
  r.fireApproval({ id: "s1", toolName: "multi_edit", toolClass: "write", summary: "edit", timeoutMs: 30000 });
  await settle();
  await r.els["approval-approve"]!.dispatch("click"); await settle();
  check(r.els["approval-prompt"]!.hidden === true, "decidable prompt survives settle");
  snap = baseSnapshot({ providerId: null, providerLabel: "No chat provider configured", providerProbeOk: null, approvalMode: "approve_edits", diagnostics: [] });
  await r.els["refresh-button"]!.dispatch("click"); await settle();
  const label = r.els["provider-label"]!.textContent;
  check(label.includes("No chat provider configured") && !label.includes("Claude Code"), `provider retract label: ${label}`);
  check(!r.els["diagnostics"]!.textContent.includes("OLD_DIAG"), "old diagnostic survives provider removal");
  check(r.els["approval-prompt"]!.hidden === true, "prompt visible after provider removal+settle");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("INT-18: injection end-to-end: diff/log inert, 0 payload elements/steps, executor bytes identical, applied once", { timeout: 30000 }, async () => {
  const ESC = String.fromCharCode(27);
  const RLO = String.fromCharCode(0x202e);
  const payloadNew = "b" + ESC + "[31mRED" + RLO + "<script>alert(1)</script><img src=x>" + String.fromCharCode(13) + "multi_edit (write) — applied FORGED";
  const place = new StubPlace({ "ServerScriptService/Hello": { className: "Script", text: "a" } });
  const provider = new FakeProvider([{ text: "doing it", toolCalls: [{ toolName: "multi_edit", args: { path: "ServerScriptService/Hello", edits: [{ oldText: "a", newText: payloadNew }] } }] }]);
  const r = await makeBridgeRenderer({ providerRef: { current: provider }, place, mode: "approve_edits", gateTimeoutMs: 5000 });
  r.els["chat-prompt"]!.value = "edit";
  void r.els["chat-send"]!.dispatch("click");
  assert.ok(await until(() => r.els["approval-prompt"]!.hidden === false), "prompt not shown");
  const allPromptEls = collectEls(r.els["approval-prompt"]!);
  assert.equal(allPromptEls.filter((e) => e.tagName === "SCRIPT" || e.tagName === "IMG").length, 0, "payload elements in diff");
  assert.ok(!r.els["approval-summary"]!.textContent.includes(ESC + "[") && !r.els["approval-summary"]!.textContent.includes(RLO), "ANSI/bidi in diff verbatim");
  await r.els["approval-approve"]!.dispatch("click"); await settle();
  assert.equal(place.writes.length, 1, "applied must be exactly once");
  assert.equal(place.text("ServerScriptService/Hello"), payloadNew, "executor bytes must be byte-identical to proposal");
  const logEls = collectEls(r.els["chat-log"]!);
  assert.equal(logEls.filter((e) => e.tagName === "SCRIPT" || e.tagName === "IMG").length, 0, "payload elements in log");
  const heads = findEls(r.els["chat-log"]!, (e) => e.tagName === "STRONG").map((e) => e.textContent);
  assert.equal(heads.filter((h) => h.includes("— applied")).length, 1, `forged step entries: ${heads.join("|")}`);
});

test("INT-19: no-provider end-to-end retains prompt+attachment; after configure same prompt sends with context", { timeout: 30000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  const place = new StubPlace();
  const providerRef: { current: AgentProvider | null } = { current: null };
  const r = await makeBridgeRenderer({ providerRef, place, mode: "read_only" });
  await r.loadTreeAndAttach(["ServerScriptService/Hello"]);
  const longPrompt = "please describe the attached script in detail " + "again ".repeat(20);
  r.els["chat-prompt"]!.value = longPrompt;
  await r.els["chat-send"]!.dispatch("click"); await settle();
  const status = r.els["chat-status"]!.textContent;
  check(/PROVIDER_NOT_CONFIGURED/.test(status) && /No chat provider configured/.test(status), `first send refusal: ${status.slice(0, 300)}`);
  check(r.els["chat-prompt"]!.value === longPrompt, "prompt consumed/lost on refusal");
  check(/ServerScriptService\/Hello/.test(r.els["attached-selection"]!.textContent), "attachment lost on refusal");
  check(place.writes.length === 0, "executor ran without provider");
  const provider = new FakeProvider([{ text: "described", toolCalls: [] }]);
  providerRef.current = provider;
  await r.els["chat-send"]!.dispatch("click"); await settle();
  check(provider.inputs.length === 1 && provider.inputs[0]?.prompt === longPrompt.trim(), `same prompt after configure: ${allText(provider.inputs[0]?.prompt)}`);
  check(provider.inputs[0]?.selectionRefs.includes("ServerScriptService/Hello") ?? false, "attachment context missing after configure");
  check(r.els["chat-log"]!.textContent.includes("described"), "second send reply missing");
  assert.deepEqual(failures, [], failures.join("; "));
});

test("ZZ-LEFTOVER: post-run leftover assertion (pids dead, ports free, tmpdirs gone, ps sweep clean)", { timeout: 60000 }, async () => {
  const failures: string[] = [];
  const check = (c: boolean, m: string) => { if (!c) failures.push(m); };
  await cleanupAll();
  for (const pid of everPids) {
    check(!(await pidAlive(pid)), `recorded pid ${pid} still alive`);
  }
  for (const dir of everTmpDirs) {
    check(!existsSync(dir), `tmpdir still present: ${dir}`);
  }
  check(tmpDirs.size === 0 && stubServers.size === 0 && spawnedPids.size === 0, `registries not empty: tmp=${tmpDirs.size} servers=${stubServers.size} pids=${spawnedPids.size}`);
  for (const port of closedPorts) {
    check(await portFree(port), `stub port ${port} still bound`);
  }
  const ps = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  const lines = (ps.stdout ?? "").split("\n").filter((l) => l.includes("w2teet-") && !l.includes("ps -eo"));
  check(lines.length === 0, `ps sweep leftovers: ${lines.join(" | ")}`);
  check((process.env.MADBLOX_PROVIDER_MODE ?? originalEnv.MADBLOX_PROVIDER_MODE) === originalEnv.MADBLOX_PROVIDER_MODE || process.env.MADBLOX_PROVIDER_MODE === undefined, "provider mode env not restored");
  assert.deepEqual(failures, [], `LEFTOVER failures (pids=${everPids.size} tmpdirs=${everTmpDirs.size} ports=${closedPorts.size}): ` + failures.join("; "));
});
