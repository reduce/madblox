import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { StudioMcpBroker, BrokerNotReadyError } from "../src/broker";
import { startBrokerHttpServer } from "../src/httpServer";

/**
 * BF-BTEET companion tests: one leg group per finding F1-F12 from
 * .wave/findings/BTEET.md (F13 accept-as-designed is covered by the
 * revised BTC-17 expectation in wave1-bteetx.test.ts; no prod change).
 * Fake-DOM renderer legs are GUI-flagged: they execute renderer/app.js
 * under a fake DOM, not a real Electron window.
 */
const APP_JS = join(__dirname, "../../renderer/app.js");
const MAIN_TS = join(__dirname, "../../src/main.ts");
// ---------- controllable stub MCP helper (cfg-file driven) ----------
const STUB_LINES = [
  'const fs = require("node:fs");',
  'const { createInterface } = require("node:readline");',
  'const STAMP = "__STAMP__";',
  'const cfgFile = process.env.BX_CONFIG || "";',
  'const cntFile = process.env.BX_COUNT || "";',
  'const pidFile = process.env.BX_PID || "";',
  'const stampFile = process.env.BX_STAMPFILE || "";',
  'function cfg() { try { return cfgFile && fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {}; } catch (e) { return {}; } }',
  'let C0 = cfg();',
  'if (pidFile) { try { fs.appendFileSync(pidFile, String(process.pid) + "\\n"); } catch (e) {} }',
  'if (stampFile && STAMP) { try { fs.appendFileSync(stampFile, STAMP + "\\n"); } catch (e) {} }',
  'function count(m, g) { if (cntFile) { try { fs.appendFileSync(cntFile, m + "@" + g + "\\n"); } catch (e) {} } }',
  'function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }',
  'function result(id, r) { send({ jsonrpc: "2.0", id: id, result: r }); }',
  'function fail(id, msg) { send({ jsonrpc: "2.0", id: id, error: { code: -32000, message: msg } }); }',
  'function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }',
  'function toolsFor(c, gen) {',
  '  if (Array.isArray(c.tools)) return c.tools;',
  '  return [',
  '    { name: "list_roblox_studios", description: "list gen" + gen, inputSchema: { type: "object", properties: {} } },',
  '    { name: "gen" + gen + "_tool", description: "gen" + gen, inputSchema: { type: "object", properties: {} } },',
  '  ];',
  '}',
  'function sessionsResult(c) {',
  '  if (c.sessionsRaw !== undefined) return c.sessionsRaw;',
  '  const s = c.sessions || [{ studio_id: "s1", name: "A" }, { studio_id: "s2", name: "B" }];',
  '  return { content: [{ type: "text", text: JSON.stringify(s) }] };',
  '}',
  'const used = new Set();',
  'const rl = createInterface({ input: process.stdin, terminal: false });',
  'rl.on("close", () => { const c = cfg(); if (!c.ignoreClose) process.exit(0); });',
  'rl.on("line", async (line) => {',
  '  let req; try { req = JSON.parse(line); } catch (e) { return; }',
  '  const id = req.id === undefined ? null : req.id;',
  '  const method = req.method || "";',
  '  if (String(method).indexOf("notifications/") === 0) return;',
  '  const c = cfg();',
  '  const gen = c.gen === undefined ? 1 : c.gen;',
  '  count(method, gen);',
  '  if (method === "initialize") {',
  '    if (c.delayInit) await delay(c.delayInit);',
  '    result(id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "bf-stub", version: "0.0.1" } });',
  '    return;',
  '  }',
  '  if (method === "ping") { result(id, {}); return; }',
  '  if (method === "tools/list") {',
  '    if (c.toolsErrorThenDie) { fail(id, c.toolsErrorMsg || "opaque boom BF"); setTimeout(() => process.exit(4), c.exitAfterToolsErrorMs || 150); return; }',
  '    if (c.delayTools) await delay(c.delayTools);',
  '    if (c.toolsError) { fail(id, c.toolsError); return; }',
  '    if (c.garbageBeforeTools && !used.has("gbt")) { used.add("gbt"); process.stdout.write("GARBAGEBURST tools\\n"); }',
  '    result(id, { tools: toolsFor(c, gen) });',
  '    return;',
  '  }',
  '  if (method === "tools/call") {',
  '    const name = req.params && req.params.name;',
  '    if (name === "list_roblox_studios") {',
  '      if (c.sessionsError) { fail(id, c.sessionsError); return; }',
  '      if (c.garbageBeforeSessions && !used.has("gbs")) { used.add("gbs"); process.stdout.write("STICKYTOKEN garbage\\n"); }',
  '      if (c.delaySessions) await delay(c.delaySessions);',
  '      result(id, sessionsResult(c));',
  '      return;',
  '    }',
  '    result(id, { content: [{ type: "text", text: "{}" }] });',
  '    return;',
  '  }',
  '  fail(id, "unknown method BF");',
  '});',
];
function stubSource(stamp: string): string {
  return "#!/usr/bin/env node\n" + STUB_LINES.join("\n").replace("__STAMP__", stamp);
}

// ---------- harness ----------
const trackedPids = new Set<number>();
const tmpRoots: string[] = [];
function track(pid: any): void { if (pid && pid > 0) trackedPids.add(pid); }
function killPid(pid: number): void { try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ } }
function pidAlive(pid: number): boolean {
  try {
    const s = readFileSync("/proc/" + pid + "/stat", "utf8");
    const state = s.slice(s.lastIndexOf(")") + 2).split(" ")[0];
    return state !== "Z" && state !== "X";
  } catch { return false; }
}
function sleep(ms: number): Promise<any> { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function within(p: any, ms: number, label: string): Promise<any> {
  let timer: any;
  const timeout = new Promise((_resolve, rej) => { timer = setTimeout(() => rej(new Error("bound exceeded: " + label)), ms); });
  try { return await Promise.race([p, timeout]); } finally { if (timer) clearTimeout(timer); }
}
async function waitFor(fn: any, ms: number, label: string): Promise<any> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await sleep(10); }
  throw new Error("waitFor exceeded: " + label);
}
function obs(msg: string): void { console.log("BF-OBS " + msg); }
function mkTmp(prefix: string): string { const d = mkdtempSync(join(tmpdir(), prefix)); tmpRoots.push(d); return d; }
const stubDir = mkTmp("bfb-stub-");
const STUB_JS = join(stubDir, "bf-stub.js");
writeFileSync(STUB_JS, stubSource(""));
function writeCfg(rig: any): void { writeFileSync(rig.cfgFile, JSON.stringify(rig.cfg)); }
function setCfg(rig: any, patch: any): void {
  for (const k of Object.keys(patch)) { if (patch[k] === undefined) delete rig.cfg[k]; else rig.cfg[k] = patch[k]; }
  writeCfg(rig);
}
function pidLines(rig: any): number[] {
  try { return readFileSync(rig.pidFile, "utf8").split("\n").map((s) => Number(s.trim())).filter((n) => n > 0); } catch { return []; }
}
function countOf(rig: any, method: string): number {
  try { return readFileSync(rig.countFile, "utf8").split("\n").filter((l) => l.startsWith(method + "@")).length; } catch { return 0; }
}
function alivePids(rig: any): number[] { return pidLines(rig).filter(pidAlive); }
function sweepRig(rig: any): void { for (const p of pidLines(rig)) { track(p); killPid(p); } }
function makeRig(cfgPatch: any = {}, opts: any = {}): any {
  const dir = mkTmp("bfb-rig-");
  const env: any = { PATH: process.env.PATH ?? "", BX_CONFIG: join(dir, "cfg.json"), BX_COUNT: join(dir, "counts.txt"), BX_PID: join(dir, "pids.txt"), BX_STAMPFILE: join(dir, "stamps.txt") };
  writeFileSync(env.BX_COUNT as string, "");
  writeFileSync(env.BX_PID as string, "");
  const rig: any = { broker: null, dir, cfgFile: env.BX_CONFIG, cfg: { gen: 1, sessions: [{ studio_id: "s1", name: "A" }, { studio_id: "s2", name: "B" }], ...cfgPatch }, countFile: env.BX_COUNT, pidFile: env.BX_PID, stampFile: env.BX_STAMPFILE, env };
  writeCfg(rig);
  const bOpts: any = { env, requestTimeoutMs: opts.timeoutMs ?? 2500, ...(opts.command ? { command: opts.command, args: opts.args ?? [] } : { command: process.execPath, args: [STUB_JS] }) };
  rig.broker = new StudioMcpBroker(bOpts);
  return rig;
}
async function stopRig(rig: any): Promise<any> {
  try { await within(rig.broker.stop(), 8000, "broker stop"); } catch { /* settled or wedged past bound */ }
  sweepRig(rig);
}
function codes(rig: any): string[] { return rig.broker.diagnostics().map((d: any) => d.code); }
async function httpJson(url: string, init?: any): Promise<any> {
  const res = await fetch(url, init);
  let body: any = {};
  try { body = await res.json(); } catch { /* empty */ }
  return { status: res.status, body };
}
function check(fails: string[], cond: boolean, label: string): void { if (!cond) fails.push(label); }
function finish(fails: string[]): void { assert.deepEqual(fails, [], "BF defects: " + fails.join(" | ")); }
// Real-timer exception: this suite exercises subprocess/socket wall-clock
// behaviour (handshake delays, keep-alive reuse); fake timers cannot drive
// spawned stubs or sockets, matching wave1-bteetx.test.ts.
test.after(async () => {
  for (const p of trackedPids) killPid(p);
  await sleep(300);
  for (const p of trackedPids) killPid(p);
  await sleep(200);
  const left = Array.from(trackedPids).filter(pidAlive);
  obs("leftover-pids=" + left.length + " " + left.join(","));
  for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  assert.equal(left.length, 0, "leftover processes: " + left.join(","));
});
function statusOf(text: string): number { const m = /^HTTP\/1\.[01] (\d{3})/.exec(text); return m ? Number(m[1]) : 0; }
function rawSend(port: number, payload: any, opts: any = {}): Promise<any> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock: Socket = netConnect(port, "127.0.0.1", () => { sock.write(payload); if (opts.halfClose) sock.end(); });
    let text = "";
    const done = (): void => { try { sock.destroy(); } catch { /* ignore */ } resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); };
    const timer = setTimeout(done, opts.readMs ?? 6000);
    sock.on("data", (d: Buffer) => {
      text += d.toString("utf8");
      const headEnd = text.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const m = /content-length: (\d+)/i.exec(text.slice(0, headEnd));
      if (m && text.length >= headEnd + 4 + Number(m[1])) { clearTimeout(timer); done(); }
    });
    sock.on("close", () => { clearTimeout(timer); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); });
    sock.on("error", () => { clearTimeout(timer); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); });
  });
}

class FakeEl {
  tagName: string;
  children: any[] = [];
  className = "";
  classList: any;
  value = "";
  selected = false;
  disabled = false;
  hidden = false;
  text = "";
  listeners: any = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.classList = {
      add: (n: string) => { this.className = (this.className + " " + n).trim(); },
      remove: (n: string) => { this.className = this.className.split(" ").filter((x: string) => x !== n).join(" "); },
      contains: (n: string) => this.className.split(" ").includes(n),
    };
  }
  get textContent(): string { return this.text + this.children.map((c: any) => c.textContent).join(""); }
  set textContent(v: any) { this.text = String(v ?? ""); this.children = []; }
  appendChild(c: any): any { this.children.push(c); return c; }
  replaceChildren(...cs: any[]): void { this.children = cs; this.text = ""; }
  addEventListener(t: string, fn: any): void { if (!this.listeners[t]) this.listeners[t] = []; this.listeners[t].push(fn); }
  async dispatch(t: string): Promise<any> { let r: any; for (const fn of this.listeners[t] ?? []) r = await fn(); return r; }
}
const RENDERER_IDS = ["diagnostics", "bridge-status", "session-picker", "refresh-button", "selection-status", "tools", "explorer-tree", "explorer-refresh", "explorer-status", "attached-selection", "chat-prompt", "chat-send", "chat-status", "chat-log", "approval-mode", "approval-prompt", "approval-summary", "approval-approve", "approval-deny"];
async function settleDom(): Promise<any> { for (let i = 0; i < 5; i++) await sleep(0); }
function snap(over: any = {}): any {
  return { state: "ready", helperPath: "/stub/StudioMCP", port: 43117, diagnostics: [], sessions: [{ studioId: "s1", name: "A" }, { studioId: "s2", name: "B" }], selectedStudioId: null, approvalMode: "read_only", tools: [], toolsError: null, ...over };
}
async function makeRenderer(overrides: any = {}, opts: any = {}): Promise<any> {
  const els: any = new Map();
  for (const id of RENDERER_IDS) els.set(id, new FakeEl("div"));
  els.get("approval-prompt").hidden = true;
  let handler: any = null;
  const api: any = {
    refresh: opts.snapshot ?? (async () => snap()),
    select: async () => ({ ok: true, selectedStudioId: "s2", diagnostics: [] }),
    setApprovalMode: async (m: string) => ({ ok: true, approvalMode: m }),
    approvalDecision: async () => ({ ok: true }),
    explorerTree: async () => ({ tree: null, diagnostics: [] }),
    chatSend: async () => ({ providerText: "", steps: [], diagnostics: [] }),
    onApprovalRequest: (fn: any) => { handler = fn; },
    ...overrides,
  };
  if (!overrides.onApprovalRequest) api.onApprovalRequest = (fn: any) => { handler = fn; };
  const document: any = { getElementById: (id: string) => els.get(id) ?? null, createElement: (t: string) => new FakeEl(t), createTextNode: (t: string) => { const e = new FakeEl("#text"); e.textContent = t; return e; } };
  const window: any = opts.absent ? {} : { madbloxBroker: api };
  vm.runInNewContext(readFileSync(APP_JS, "utf8"), { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settleDom();
  return { els, api, fireApproval: (r: any) => { if (handler) handler(r); } };
}
function allDomText(els: any): string { return Array.from(els.values()).map((e: any) => e.textContent).join(" | "); }

test("BF F3/AC-23: concurrent start spawns once; stop during starting wins", async () => {
  const fails: string[] = [];
  const rigA = makeRig({ delayInit: 1200 }, { timeoutMs: 4000 });
  try {
    const pair: any = await Promise.all([rigA.broker.start(), rigA.broker.start()]);
    obs("F3 concurrent state=" + rigA.broker.state + " init=" + countOf(rigA, "initialize") + " pids=" + pidLines(rigA).join(","));
    check(fails, rigA.broker.state === "ready", "concurrent start state=" + rigA.broker.state);
    check(fails, countOf(rigA, "initialize") === 1, "concurrent start initialize=" + countOf(rigA, "initialize") + " expected 1");
    check(fails, JSON.stringify(pair[0].map((d: any) => d.code)) === JSON.stringify(pair[1].map((d: any) => d.code)), "concurrent start diagnostics diverge");
    check(fails, alivePids(rigA).length === 1, "concurrent start alive=" + alivePids(rigA).length);
  } finally { await stopRig(rigA); }
  const rigB = makeRig({ delayInit: 1500 }, { timeoutMs: 4000 });
  try {
    const started = rigB.broker.start();
    await sleep(200);
    await within(rigB.broker.stop(), 5000, "F3 stop during starting");
    await within(started, 5000, "F3 start settle after stop");
    check(fails, rigB.broker.state === "stopped", "stop-during-start state=" + rigB.broker.state);
    await sleep(300);
    check(fails, alivePids(rigB).length === 0, "stop-during-start alive=" + alivePids(rigB).join(","));
    await rigB.broker.start();
    check(fails, rigB.broker.state === "ready", "restart after stop state=" + rigB.broker.state);
    check(fails, countOf(rigB, "initialize") === 2, "restart initialize=" + countOf(rigB, "initialize") + " expected 2");
  } finally { await stopRig(rigB); }
  finish(fails);
});

test("BF F4/AC-19: overlapping refreshes single-flight (broker + HTTP)", async () => {
  const fails: string[] = [];
  const rig = makeRig({ delaySessions: 300, delayTools: 300 }, { timeoutMs: 4000 });
  let http: any = null;
  try {
    await rig.broker.start();
    const s0 = countOf(rig, "tools/call");
    const t0 = countOf(rig, "tools/list");
    await Promise.all([rig.broker.refreshSessions(), rig.broker.refreshSessions(), rig.broker.listTools(true), rig.broker.listTools(true)]);
    obs("F4 pair dS=" + (countOf(rig, "tools/call") - s0) + " dT=" + (countOf(rig, "tools/list") - t0));
    check(fails, countOf(rig, "tools/call") - s0 === 1, "F4 sessions delta=" + (countOf(rig, "tools/call") - s0));
    check(fails, countOf(rig, "tools/list") - t0 === 1, "F4 tools delta=" + (countOf(rig, "tools/list") - t0));
    const s1 = countOf(rig, "tools/call");
    const t1 = countOf(rig, "tools/list");
    await Promise.all([rig.broker.refreshAll(), rig.broker.refreshAll()]);
    check(fails, countOf(rig, "tools/call") - s1 === 1, "F4 refreshAll pair sessions delta=" + (countOf(rig, "tools/call") - s1));
    check(fails, countOf(rig, "tools/list") - t1 === 1, "F4 refreshAll pair tools delta=" + (countOf(rig, "tools/list") - t1));
    await rig.broker.refreshAll();
    check(fails, countOf(rig, "tools/call") - s1 === 2, "F4 post-settle sessions delta=" + (countOf(rig, "tools/call") - s1));
    check(fails, countOf(rig, "tools/list") - t1 === 2, "F4 post-settle tools delta=" + (countOf(rig, "tools/list") - t1));
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    setCfg(rig, { delaySessions: 800, delayTools: 800 });
    const ih0 = countOf(rig, "tools/list");
    const race: any = await within(Promise.all([httpJson(http.url + "/tools?refresh=1"), httpJson(http.url + "/refresh", { method: "POST" })]), 9000, "F4 http race");
    obs("F4 http race statuses=" + race[0].status + "/" + race[1].status + " dT=" + (countOf(rig, "tools/list") - ih0));
    check(fails, race[0].status === 200 && race[1].status === 200, "F4 http race statuses=" + race[0].status + "/" + race[1].status);
    check(fails, countOf(rig, "tools/list") - ih0 === 1, "F4 http race tools delta=" + (countOf(rig, "tools/list") - ih0) + " expected 1");
  } finally { if (http) await http.close().catch(() => {}); await stopRig(rig); }
  finish(fails);
});

test("BF F1/F12/AC-31: failed forced refresh invalidates cache; empty not cached; generation guard", async () => {
  const fails: string[] = [];
  // Leg A: RPC error on forced refresh (helper stays alive) must invalidate cache serving.
  const rigA = makeRig({ gen: 1 }, { timeoutMs: 2500 });
  try {
    await rigA.broker.start();
    await rigA.broker.listTools();
    check(fails, countOf(rigA, "tools/list") === 1, "A setup count=" + countOf(rigA, "tools/list"));
    setCfg(rigA, { toolsError: "opaque boom BF" });
    let errA = "";
    try { await rigA.broker.listTools(true); } catch (e: any) { errA = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    check(fails, errA.length > 0, "A forced refresh did not reject");
    check(fails, rigA.broker.state === "ready", "A state after alive RPC error=" + rigA.broker.state + " expected ready (BSEA-3 recovery)");
    const cA = countOf(rigA, "tools/list");
    let unforcedA = "resolved";
    try { const t = await rigA.broker.listTools(); unforcedA = "served:" + t.map((x: any) => x.name).join(","); } catch (e: any) { unforcedA = "rejected:" + (e instanceof BrokerNotReadyError ? e.diagnostic.code : "?"); }
    obs("F1 A unforced=" + unforcedA + " delta=" + (countOf(rigA, "tools/list") - cA));
    check(fails, countOf(rigA, "tools/list") - cA === 1, "A unforced after failed forced delta=" + (countOf(rigA, "tools/list") - cA) + " expected 1 fresh round-trip");
    check(fails, unforcedA.startsWith("rejected:"), "A unforced served stale as success: " + unforcedA);
    setCfg(rigA, { toolsError: undefined });
    const recoveredA = await rigA.broker.listTools();
    check(fails, recoveredA.some((t: any) => t.name === "gen1_tool"), "A recovery after clearing error failed");
  } finally { await stopRig(rigA); }
  // Leg B: empty success is not cached as live; happy-path cache intact after.
  const rigB = makeRig({ tools: [] }, { timeoutMs: 2500 });
  try {
    await rigB.broker.start();
    const firstB = await rigB.broker.listTools();
    check(fails, firstB.length === 0, "B first not empty");
    await rigB.broker.listTools();
    check(fails, countOf(rigB, "tools/list") === 2, "B empty cached count=" + countOf(rigB, "tools/list") + " expected 2");
    setCfg(rigB, { tools: undefined });
    const thirdB = await rigB.broker.listTools();
    check(fails, thirdB.some((t: any) => t.name === "gen1_tool"), "B third not gen1");
    await rigB.broker.listTools();
    check(fails, countOf(rigB, "tools/list") === 3, "B happy-path cache broken count=" + countOf(rigB, "tools/list") + " expected 3");
  } finally { await stopRig(rigB); }
  // Leg C: slow stale fetch must not overwrite newer cache (generation guard).
  const rigC = makeRig({ gen: 1, delayTools: 1200 }, { timeoutMs: 4000 });
  try {
    await rigC.broker.start();
    const slowC = rigC.broker.listTools(true);
    await sleep(300);
    setCfg(rigC, { gen: 2, delayTools: 0 });
    const fastC = await rigC.broker.listTools(true);
    check(fails, fastC.some((t: any) => t.name === "gen2_tool"), "C fast not gen2");
    const slowResC = await within(slowC, 6000, "C slow settle");
    const cachedC = await rigC.broker.listTools();
    obs("F12 C slow=" + slowResC.map((t: any) => t.name).join(",") + " cached=" + cachedC.map((t: any) => t.name).join(","));
    check(fails, cachedC.some((t: any) => t.name === "gen2_tool") && !cachedC.some((t: any) => t.name === "gen1_tool"), "C slow stale overwrote newer cache");
  } finally { await stopRig(rigC); }
  // Leg D: RPC error then die within grace -> failed, unforced rejects, HTTP 503.
  const rigD = makeRig({ gen: 1 }, { timeoutMs: 2500 });
  let httpD: any = null;
  try {
    await rigD.broker.start();
    await rigD.broker.listTools();
    setCfg(rigD, { toolsErrorThenDie: true, toolsErrorMsg: "opaque boom BF", exitAfterToolsErrorMs: 150 });
    let errD = "";
    try { await rigD.broker.listTools(true); } catch (e: any) { errD = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    obs("F1 D err=" + errD + " state=" + rigD.broker.state);
    check(fails, errD.length > 0, "D forced did not reject");
    check(fails, rigD.broker.state === "failed", "D state after error-then-die=" + rigD.broker.state + " expected failed");
    let unforcedD = "resolved";
    try { const t = await rigD.broker.listTools(); unforcedD = "served:" + t.map((x: any) => x.name).join(","); } catch { unforcedD = "rejected"; }
    check(fails, unforcedD.startsWith("rejected"), "D unforced served stale: " + unforcedD);
    httpD = await startBrokerHttpServer(rigD.broker, { port: 0 });
    const toolsD = await httpJson(httpD.url + "/tools");
    check(fails, toolsD.status === 503, "D GET /tools=" + toolsD.status + " expected 503");
  } finally { if (httpD) await httpD.close().catch(() => {}); await stopRig(rigD); }
  // Leg E: timed-out forced refresh invalidates cache; next non-force re-fetches.
  const rigE = makeRig({ gen: 1 }, { timeoutMs: 1500 });
  try {
    await rigE.broker.start();
    await rigE.broker.listTools();
    setCfg(rigE, { delayTools: 6000 });
    let errE = "";
    try { await rigE.broker.listTools(true); } catch (e: any) { errE = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    check(fails, errE.length > 0, "E forced timeout did not reject");
    setCfg(rigE, { delayTools: 0 });
    const cE = countOf(rigE, "tools/list");
    const unforcedE = await rigE.broker.listTools();
    obs("F12 E unforced=" + unforcedE.map((t: any) => t.name).join(",") + " delta=" + (countOf(rigE, "tools/list") - cE));
    check(fails, countOf(rigE, "tools/list") - cE === 1, "E unforced delta=" + (countOf(rigE, "tools/list") - cE) + " expected 1");
    check(fails, unforcedE.some((t: any) => t.name === "gen1_tool"), "E unforced not gen1");
  } finally { await stopRig(rigE); }
  finish(fails);
});

test("BF F2: sticky transport error does not poison later failure diagnostics", async () => {
  const fails: string[] = [];
  const rig = makeRig({ garbageBeforeSessions: true }, { timeoutMs: 2500 });
  try {
    await rig.broker.start();
    let sessOk = true;
    try { await rig.broker.refreshSessions(); } catch { sessOk = false; }
    obs("F2 sessionsOkAfterGarbage=" + sessOk);
    check(fails, sessOk, "F2 sessions call after garbage failed (SDK resync expected)");
    if (sessOk) {
      setCfg(rig, { toolsError: "unrelated tools boom BF" });
      let msg = "";
      try { await rig.broker.listTools(true); } catch (e: any) { msg = e instanceof BrokerNotReadyError ? e.diagnostic.message : String(e); }
      obs("F2 laterFailure=" + msg.slice(0, 300));
      check(fails, msg.includes("unrelated tools boom BF"), "F2 later failure missing own cause: " + msg.slice(0, 200));
      check(fails, !msg.includes("STICKYTOKEN"), "F2 STICKYTOKEN poisoned later diagnostic: " + msg.slice(0, 300));
    }
  } finally { await stopRig(rig); }
  finish(fails);
});

test("BF F5: exact loopback Host/Origin validation matrix; forged select cannot mutate", async () => {
  const fails: string[] = [];
  const rig = makeRig({}, { timeoutMs: 2500 });
  let http: any = null;
  try {
    await rig.broker.start();
    await rig.broker.refreshSessions();
    rig.broker.selectSession("s1");
    await rig.broker.listTools();
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const port = http.port;
    const get = (hostLine: any, originLine?: string, version = "HTTP/1.1", path = "/tools") => {
      let raw = "GET " + path + " " + version + "\r\n";
      if (hostLine !== null) raw += "Host: " + hostLine + "\r\n";
      if (originLine !== undefined) raw += "Origin: " + originLine + "\r\n";
      raw += "Connection: close\r\n\r\n";
      return rawSend(port, raw, { readMs: 4000 });
    };
    const row = async (label: string, expected: number, p: any) => {
      const r = await p;
      obs("F5 " + label + " status=" + r.status + " expected=" + expected);
      check(fails, r.status === expected, "F5 " + label + ": status=" + r.status + " expected " + expected);
      return r;
    };
    await row("missing-host-http10", 403, get(null, undefined, "HTTP/1.0"));
    await row("loopback-port", 200, get("127.0.0.1:" + port));
    await row("localhost-upper", 200, get("LOCALHOST:" + port));
    await row("localhost-mixed", 200, get("LocalHost:" + port));
    await row("localhost-no-port", 200, get("localhost"));
    await row("wrong-port-99999", 403, get("localhost:99999"));
    await row("at-evil-host", 403, get("127.0.0.1:" + port + "<evil.example"));
    await row("port-extra-colon", 403, get("127.0.0.1:" + port + ":extra"));
    await row("empty-port", 403, get("127.0.0.1:"));
    await row("bracket-v6", 200, get("[::1]:" + port));
    await row("expanded-v6", 200, get("[0:0:0:0:0:0:0:1]:" + port));
    await row("compressed-v6-long", 200, get("[0::1]:" + port));
    await row("unbracketed-v6", 403, get("::1"));
    await row("ows-host", 200, get(" 127.0.0.1:" + port + " "));
    await row("plain-evil-host", 403, get("evil.example"));
    await row("shorthand-127.1-host", 403, get("127.1:" + port));
    await row("origin-loopback", 200, get("127.0.0.1:" + port, "http://127.0.0.1:" + port));
    await row("origin-localhost-upper", 200, get("127.0.0.1:" + port, "http://LOCALHOST:" + port));
    await row("origin-v6-bracket", 200, get("127.0.0.1:" + port, "http://[::1]:" + port));
    await row("origin-v6-expanded-unbracketed", 200, get("127.0.0.1:" + port, "http://0:0:0:0:0:0:0:1:" + port));
    await row("origin-shorthand-127.1", 403, get("127.0.0.1:" + port, "http://127.1:" + port));
    await row("origin-userinfo-tab", 403, get("127.0.0.1:" + port, "http://evil.example%09<127.0.0.1:" + port));
    await row("origin-at-evil", 403, get("127.0.0.1:" + port, "http://127.0.0.1:" + port + "<evil.example"));
    await row("origin-null", 403, get("127.0.0.1:" + port, "null"));
    await row("origin-file", 403, get("127.0.0.1:" + port, "file://"));
    await row("origin-scheme-relative", 403, get("127.0.0.1:" + port, "//127.0.0.1:" + port));
    await row("origin-evil", 403, get("127.0.0.1:" + port, "https://evil.example"));
    const forgedSessions = await row("forged-host-sessions", 403, get("127.0.0.1:" + port + "<evil.example", undefined, "HTTP/1.1", "/sessions"));
    check(fails, forgedSessions.text.includes("LOOPBACK_ONLY") && !forgedSessions.text.includes("s1"), "F5 forged sessions leaked data or missing LOOPBACK_ONLY: " + forgedSessions.text.slice(0, 200));
    const selBody = JSON.stringify({ studioId: "s2" });
    const forgedSel = await rawSend(port, "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "<evil.example\r\nContent-Type: application/json\r\nContent-Length: " + selBody.length + "\r\nConnection: close\r\n\r\n" + selBody, { readMs: 4000 });
    obs("F5 forged-select status=" + forgedSel.status + " selected=" + String(rig.broker.registry.selectedId()));
    check(fails, forgedSel.status === 403 && rig.broker.registry.selectedId() === "s1", "F5 forged select mutated state status=" + forgedSel.status + " sel=" + String(rig.broker.registry.selectedId()));
  } finally { if (http) await http.close().catch(() => {}); await stopRig(rig); }
  finish(fails);
});

test("BF F6: unread GET body does not poison keep-alive reuse", async () => {
  const fails: string[] = [];
  const rig = makeRig({}, { timeoutMs: 2500 });
  let http: any = null;
  try {
    await rig.broker.start();
    await rig.broker.refreshSessions();
    http = await startBrokerHttpServer(rig.broker, { port: 0, bodyTimeoutMs: 400 });
    const port = http.port;
    const getBody = "x".repeat(70000);
    const reuse: any = await new Promise((resolve) => {
      const sock: Socket = netConnect(port, "127.0.0.1", () => {
        sock.write("GET /tools HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Length: " + getBody.length + "\r\n\r\n" + getBody);
      });
      let buf = "";
      let first = 0;
      let second = 0;
      let sentSecond = false;
      const to = setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } resolve({ first, second }); }, 6000);
      sock.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (first === 0) first = statusOf(buf);
        if (!sentSecond && first === 200) {
          const he = buf.indexOf("\r\n\r\n");
          const m = /content-length: (\d+)/i.exec(buf.slice(0, he));
          if (m && buf.length >= he + 4 + Number(m[1])) {
            sentSecond = true;
            buf = buf.slice(he + 4 + Number(m[1]));
            sock.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: close\r\n\r\n");
          }
        } else if (sentSecond) {
          second = statusOf(buf);
          if (second > 0) { clearTimeout(to); try { sock.destroy(); } catch { /* ignore */ } resolve({ first, second }); }
        }
      });
      sock.on("error", () => { clearTimeout(to); resolve({ first, second }); });
      sock.on("close", () => { clearTimeout(to); resolve({ first, second }); });
    });
    obs("F6 reuse first=" + reuse.first + " second=" + reuse.second);
    check(fails, reuse.first === 200, "F6 first status=" + reuse.first);
    check(fails, reuse.second === 200, "F6 reused socket status=" + reuse.second + " (unread body poisoned keep-alive)");
    const health = await httpJson(http.url + "/health");
    check(fails, health.status === 200, "F6 health after=" + health.status);
  } finally { if (http) await http.close().catch(() => {}); await stopRig(rig); }
  finish(fails);
});

test("BF F7: broker ctor timeout validation is loud for every invalid value", async () => {
  const fails: string[] = [];
  // REVISED per BF-BTEET review (F-14 integer rule, SUPERSEDED): 0.5 moved valid->invalid.
  const invalid: number[] = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, 0.5];
  for (const v of invalid) {
    const b = new StudioMcpBroker({ command: process.execPath, args: [STUB_JS], requestTimeoutMs: v, env: { PATH: process.env.PATH ?? "" } });
    const diag: any = b.timeoutDiagnostic;
    obs("F7 ctor v=" + String(v) + " diag=" + (diag ? diag.code : "null"));
    check(fails, diag !== null && diag.code === "BROKER_TIMEOUT_INVALID", "F7 v=" + String(v) + " expected BROKER_TIMEOUT_INVALID got " + JSON.stringify(diag));
    check(fails, diag !== null && diag.message.includes(String(v)) && diag.message.includes("5000"), "F7 v=" + String(v) + " diagnostic does not name value+fallback: " + (diag ? diag.message : ""));
    check(fails, b.diagnostics().some((d: any) => d.code === "BROKER_TIMEOUT_INVALID"), "F7 v=" + String(v) + " diagnostic missing from diagnostics()");
  }
  const valid: number[] = [1, 5000, 2147483647];
  for (const v of valid) {
    const b = new StudioMcpBroker({ command: process.execPath, args: [STUB_JS], requestTimeoutMs: v, env: { PATH: process.env.PATH ?? "" } });
    check(fails, b.timeoutDiagnostic === null, "F7 valid v=" + String(v) + " wrongly diagnosed");
  }
  const unset = new StudioMcpBroker({ command: process.execPath, args: [STUB_JS], env: { PATH: process.env.PATH ?? "" } });
  check(fails, unset.timeoutDiagnostic === null, "F7 unset wrongly diagnosed");
  finish(fails);
});

test("BF F10/BC-3: padded studio_id and tool name trimmed at HTTP, broker, and IPC boundaries", async () => {
  const fails: string[] = [];
  const rig = makeRig({}, { timeoutMs: 2500 });
  let http: any = null;
  let httpAuto: any = null;
  try {
    await rig.broker.start();
    await rig.broker.refreshSessions();
    rig.broker.selectSession("s2");
    check(fails, rig.broker.selectSession(" s1 ") === true && rig.broker.registry.selectedId() === "s1", "F10 broker padded select failed sel=" + String(rig.broker.registry.selectedId()));
    check(fails, rig.broker.selectSession("") === false && rig.broker.registry.selectedId() === "s1", "F10 empty select mutated selection");
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const viaHttp = await httpJson(http.url + "/sessions/select", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: " s2 " }) });
    check(fails, viaHttp.status === 200 && rig.broker.registry.selectedId() === "s2", "F10 HTTP padded select=" + viaHttp.status);
    const paddedWrite = await httpJson(http.url + "/tools/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: " multi_edit ", arguments: { studio_id: "s2" } }) });
    obs("F10 padded multi_edit status=" + paddedWrite.status + " toolClass=" + String(paddedWrite.body.toolClass));
    check(fails, paddedWrite.status === 403 && paddedWrite.body.toolClass === "write", "F10 padded tool name not trimmed-classified status=" + paddedWrite.status + " class=" + String(paddedWrite.body.toolClass));
    const paddedRead = await httpJson(http.url + "/tools/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: " list_roblox_studios ", arguments: {} }) });
    check(fails, paddedRead.status === 200, "F10 padded read tool status=" + paddedRead.status + " body=" + JSON.stringify(paddedRead.body).slice(0, 200));
    const wsName = await httpJson(http.url + "/tools/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "   ", arguments: {} }) });
    check(fails, wsName.status === 400, "F10 whitespace tool name status=" + wsName.status + " expected 400");
    await http.close();
    http = null;
    httpAuto = await startBrokerHttpServer(rig.broker, { port: 0, approvalMode: "full_auto" });
    const play = await httpJson(httpAuto.url + "/playtest/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: " s1 " }) });
    obs("F10 playtest padded status=" + play.status + " body=" + JSON.stringify(play.body).slice(0, 250));
    check(fails, play.status === 200 && play.body.session && play.body.session.studioId === "s1", "F10 playtest padded studioId status=" + play.status);
    const mainSrc = readFileSync(MAIN_TS, "utf8");
    check(fails, mainSrc.includes("trimmedStudioId") && mainSrc.includes("studioId.trim()"), "F10 IPC broker:select does not trim (source check, electron-coupled handler)");
    check(fails, rig.broker.registry.selectedId() === "s2", "F10 playtest start changed selection unexpectedly sel=" + String(rig.broker.registry.selectedId()));
  } finally { if (http) await http.close().catch(() => {}); if (httpAuto) await httpAuto.close().catch(() => {}); await stopRig(rig); }
  finish(fails);
});

test("BF F8: helper identity re-stated before spawn; TOCTOU race measured over 20 runs", { timeout: 120000 }, async () => {
  const fails: string[] = [];
  // Deterministic: nonexecutable helper fails coded with zero spawns.
  const detDir = mkTmp("bfb-toctou-");
  const nx = join(detDir, "nonexec");
  writeFileSync(nx, stubSource("N"));
  chmodSync(nx, 0o644);
  const detBroker = new StudioMcpBroker({ command: nx, env: { PATH: process.env.PATH ?? "" }, requestTimeoutMs: 2000 });
  await within(detBroker.start(), 5000, "F8 nonexec start");
  check(fails, detBroker.state === "failed", "F8 nonexec state=" + detBroker.state);
  check(fails, detBroker.diagnostics().some((d: any) => d.severity === "error"), "F8 nonexec no error diagnostic");
  // Racing swapper fixture (same mechanism as BTC-12): a separate process
  // atomically toggles the helper path between stub A and stub B every 1ms.
  // Residual race between the pre-spawn re-stat and execve is noted in
  // broker.ts; this leg reports the observed counts honestly and asserts
  // only that changed-during-probe detections occur, never that silent
  // execution of B is impossible.
  const raceDir = mkTmp("bfb-race-");
  const helperPath = join(raceDir, "helperX");
  const srcA = join(raceDir, "srcA.js");
  const srcB = join(raceDir, "srcB.js");
  writeFileSync(srcA, stubSource("AAA"));
  writeFileSync(srcB, stubSource("BBB"));
  chmodSync(srcA, 0o755);
  chmodSync(srcB, 0o755);
  writeFileSync(helperPath, stubSource("AAA"));
  chmodSync(helperPath, 0o755);
  const swapScript = join(raceDir, "swapper.js");
  writeFileSync(swapScript, [
    "const fs=require('node:fs');",
    "const P=process.argv[2],A=process.argv[3],B=process.argv[4],T=process.argv[5];",
    "const sab=new Int32Array(new SharedArrayBuffer(4));",
    "let flip=false;",
    "while(true){ flip=!flip; try{ fs.copyFileSync(flip?B:A,T); fs.renameSync(T,P); }catch(e){} Atomics.wait(sab,0,0,1); }",
  ].join("\n"));
  let silentB = 0;
  let readyA = 0;
  let changedDiag = 0;
  let failedOther = 0;
  for (let iter = 0; iter < 20; iter++) {
    writeFileSync(helperPath, stubSource("AAA"));
    chmodSync(helperPath, 0o755);
    const rig = makeRig({ stampNote: "race" + iter }, { timeoutMs: 2500 });
    const swapper = spawn(process.execPath, [swapScript, helperPath, srcA, srcB, join(raceDir, "tmp" + iter)], { env: { PATH: process.env.PATH ?? "" }, stdio: "ignore" });
    track(swapper.pid);
    // Wait until the swapper is actually toggling (identity churns), so the
    // measurement exercises the race window rather than swapper startup.
    const ino0 = statSync(helperPath).ino;
    const churnDeadline = Date.now() + 1500;
    while (Date.now() < churnDeadline) {
      if (statSync(helperPath).ino !== ino0) break;
      await sleep(2);
    }
    const broker = new StudioMcpBroker({
      command: helperPath,
      env: { PATH: process.env.PATH ?? "", BX_CONFIG: rig.cfgFile, BX_COUNT: rig.countFile, BX_PID: rig.pidFile, BX_STAMPFILE: rig.stampFile },
      requestTimeoutMs: 2500,
    });
    try {
      await within(broker.start(), 6000, "F8 race start " + iter);
      await sleep(120);
      let stamps = "";
      try { stamps = readFileSync(rig.stampFile, "utf8"); } catch { /* none */ }
      const ranB = stamps.split("\n").includes("BBB");
      const ranA = stamps.split("\n").includes("AAA");
      const cd = broker.diagnostics().some((d: any) => d.code === "HELPER_CHANGED_DURING_PROBE");
      obs("F8 race iter=" + iter + " state=" + broker.state + " ranA=" + ranA + " ranB=" + ranB + " changedDiag=" + cd);
      if (broker.state === "ready" && ranB && !cd) silentB++;
      else if (broker.state === "ready" && ranA) readyA++;
      else if (cd) changedDiag++;
      else failedOther++;
      check(fails, broker.state !== "starting", "F8 iter " + iter + " stuck starting");
    } finally {
      try { swapper.kill("SIGKILL"); } catch { /* already dead */ }
      try { await within(broker.stop(), 7000, "F8 race stop"); } catch { /* bound */ }
      sweepRig(rig);
    }
  }
  obs("F8 SUMMARY silentB=" + silentB + " readyA=" + readyA + " changedDuringProbe=" + changedDiag + " failedOther=" + failedOther + " of 20 (residual race: silentB is measured, not guaranteed zero)");
  check(fails, changedDiag > 0, "F8 expected HELPER_CHANGED_DURING_PROBE detections over 20 racing runs, got changed=" + changedDiag + " silentB=" + silentB + " readyA=" + readyA);
  finish(fails);
});

test("BF F9: renderer safe text (no object coercion) and session dedupe by trimmed id (fake-DOM, GUI-flagged)", async () => {
  const fails: string[] = [];
  const xss = String.fromCharCode(60) + "img src=x onerror=alert(1)" + String.fromCharCode(62);
  const storm = snap({
    sessions: [null, 42, { studioId: " v1 ", name: "One" }, { studioId: "v1", name: "Dup" }, { studioId: 0, name: "Zero" }, { studioId: "0", name: "ZeroDup" }, { studioId: "v2", name: { bad: 1 } }, { studioId: "v3", name: xss }],
    tools: [{ name: "good1", description: { bad: 1 }, toolClass: { bad: 1 } }, { name: "good2", description: "ok.desc", toolClass: "read" }],
    diagnostics: [{ code: "X1", severity: "error", message: { bad: 1 }, hint: { bad: 2 } }, { code: "X2", severity: "warn", message: "plain msg" }],
    selectedStudioId: "v1",
  });
  const rr = await makeRenderer({}, { snapshot: async () => storm });
  const everything = allDomText(rr.els);
  const pickerVals = rr.els.get("session-picker").children.map((c: any) => c.value);
  obs("F9 picker=" + JSON.stringify(pickerVals) + " tools=" + rr.els.get("tools").textContent.slice(0, 200));
  check(fails, !everything.includes("[object Object]"), "F9 rendered [object Object]");
  check(fails, !everything.includes("undefined"), "F9 rendered undefined text");
  const nonEmpty = pickerVals.filter((v: string) => v !== "");
  check(fails, new Set(nonEmpty).size === nonEmpty.length, "F9 duplicate picker values " + JSON.stringify(pickerVals));
  check(fails, nonEmpty.join(",") === "v1,0,v2,v3", "F9 picker values " + JSON.stringify(nonEmpty) + " expected v1,0,v2,v3 first-wins");
  check(fails, rr.els.get("tools").textContent.includes("good1") && rr.els.get("tools").textContent.includes("ok.desc"), "F9 tools text missing good entries: " + rr.els.get("tools").textContent.slice(0, 200));
  check(fails, everything.includes(xss), "F9 XSS payload not inert text");
  finish(fails);
});

test("BF F11: renderer approval double-click ignored; stale decision advances to live queued prompt (fake-DOM, GUI-flagged)", async () => {
  const fails: string[] = [];
  const decisionsA: string[] = [];
  const ra = await makeRenderer({ approvalDecision: async (id: string) => { decisionsA.push(id); await sleep(250); return { ok: true }; } });
  ra.fireApproval({ id: "req-1", toolName: "multi_edit", toolClass: "write", summary: "FIRST", timeoutMs: 30000 });
  await settleDom();
  const c1 = ra.els.get("approval-approve").dispatch("click");
  const c2 = ra.els.get("approval-approve").dispatch("click");
  await Promise.all([c1, c2]);
  await settleDom();
  obs("F11 doubleclick decisions=" + JSON.stringify(decisionsA));
  check(fails, decisionsA.length === 1, "F11 double-click sent " + decisionsA.length + " decisions expected 1");
  const rb = await makeRenderer({ approvalDecision: async () => { await sleep(200); return { ok: false, code: "APPROVAL_STALE_OR_UNKNOWN" }; } });
  rb.fireApproval({ id: "req-1", toolName: "multi_edit", toolClass: "write", summary: "FIRST-PROMPT", timeoutMs: 30000 });
  await settleDom();
  const decP = rb.els.get("approval-approve").dispatch("click");
  rb.fireApproval({ id: "req-2", toolName: "multi_edit", toolClass: "write", summary: "SECOND-PROMPT", timeoutMs: 30000 });
  await settleDom();
  await decP;
  await settleDom();
  const summaryNow = rb.els.get("approval-summary").textContent;
  obs("F11 stale summary=" + JSON.stringify(summaryNow) + " status=" + rb.els.get("chat-status").textContent.slice(0, 160));
  check(fails, summaryNow.includes("SECOND-PROMPT") && rb.els.get("approval-prompt").hidden === false, "F11 stranded on dead prompt summary=" + JSON.stringify(summaryNow.slice(0, 160)));
  check(fails, rb.els.get("chat-status").textContent.includes("APPROVAL_STALE_OR_UNKNOWN"), "F11 stale diagnostic missing in status: " + rb.els.get("chat-status").textContent.slice(0, 160));
  const rc = await makeRenderer({ approvalDecision: async () => ({ ok: false, code: "APPROVAL_STALE_OR_UNKNOWN" }) });
  rc.fireApproval({ id: "req-9", toolName: "multi_edit", toolClass: "write", summary: "ONLY-PROMPT", timeoutMs: 30000 });
  await settleDom();
  await rc.els.get("approval-approve").dispatch("click");
  await settleDom();
  check(fails, rc.els.get("approval-prompt").hidden === false && rc.els.get("chat-status").textContent.includes("APPROVAL_STALE_OR_UNKNOWN"), "F11 no-queue refusal should keep prompt visible with diagnostic (BSEA-6) hidden=" + rc.els.get("approval-prompt").hidden);
  finish(fails);
});