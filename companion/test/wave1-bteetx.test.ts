import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as netServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { StudioMcpBroker, BrokerNotReadyError, parseBrokerTimeoutMs, DEFAULT_TIMEOUT_MS } from "../src/broker";
import { startBrokerHttpServer, type BrokerHttpHandle } from "../src/httpServer";
import { ApprovalGate } from "../src/approvals";
import { probeHost } from "../src/diagnostics";

/**
 * WAVE 1 BTEET-X (phase 12): executes .wave/bteet.md BTC-1..18 against
 * current code. Desired-behaviour assertions are the spec; a failing
 * BTC is a DEFECT finding (recorded in .wave/findings/BTEET.md), never
 * silently re-asserted as known behaviour. Harness caps H1-H10 are
 * built inside this test file only (controllable stub, raw transport,
 * port grabber, TOCTOU swapper process, fake-DOM renderer, env-isolated
 * child spawns). GUI/live-only sub-legs are UNVERIFIED (see
 * .wave/bteet-x.md), not claimed. Every spawned pid is registered and
 * SIGKILLed in finally; a leftover sweep is recorded in test.after.
 */
const APP_JS = join(__dirname, "../../renderer/app.js");
const CLI_JS = join(__dirname, "../src/cli.js");

// ---------- H1/H2/H3/H4 stub MCP helper (config-file driven) ----------
const STUB_BODY = String.raw`
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const STAMP = "__STAMP__";
const cfgFile = process.env.BX_CONFIG || "";
const cntFile = process.env.BX_COUNT || "";
const pidFile = process.env.BX_PID || "";
const stampFile = process.env.BX_STAMPFILE || "";
function cfg() { try { return cfgFile && fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {}; } catch { return {}; } }
let C0 = cfg();
if (pidFile) { try { fs.appendFileSync(pidFile, String(process.pid) + "\n"); } catch {} }
if (stampFile && STAMP) { try { fs.appendFileSync(stampFile, STAMP + "\n"); } catch {} }
if (C0.ignoreSigterm) process.on("SIGTERM", () => {});

if (C0.garbageBeforeInit) { for (let i = 0; i < C0.garbageBeforeInit; i++) process.stdout.write("GARBAGEBURST" + i + " not json\n"); }
if (C0.garbageInitThenEof) {
  process.stdout.write(Buffer.concat([Buffer.from([0, 1, 2]), Buffer.alloc(1024 * 1024, 65)]));
  process.stdout.write("\n");
  setTimeout(() => process.exit(4), 120);
}
function count(m, g) { if (cntFile) { try { fs.appendFileSync(cntFile, m + "@" + g + "\n"); } catch {} } }
function send(o) { process.stdout.write(JSON.stringify(o) + "\n"); }
function result(id, r) { send({ jsonrpc: "2.0", id: id, result: r }); }
function fail(id, msg) { send({ jsonrpc: "2.0", id: id, error: { code: -32000, message: msg } }); }
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
function toolsFor(c, gen) {
  if (Array.isArray(c.tools)) return c.tools;
  return [
    { name: "list_roblox_studios", description: "list gen" + gen, inputSchema: { type: "object", properties: {} } },
    { name: "gen" + gen + "_tool", description: "café-gen" + gen, inputSchema: { type: "object", properties: {} } },
  ];
}
function sessionsResult(c) {
  if (c.sessionsRaw !== undefined) return c.sessionsRaw;
  const s = c.sessions || [{ studio_id: "s1", name: "A" }];
  return { content: [{ type: "text", text: JSON.stringify(s) }] };
}
const used = new Set();
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("close", () => { const c = cfg(); if (!c.ignoreClose && !c.ignoreSigterm) process.exit(0); });
rl.on("line", async (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  const id = req.id === undefined ? null : req.id;
  const method = req.method || "";
  if (String(method).indexOf("notifications/") === 0) return;
  const c = cfg();
  const gen = c.gen === undefined ? 1 : c.gen;
  count(method, gen);
  if (method === "initialize") {
    if (c.exitOnInit) { process.exit(3); }
    if (c.halfInit) { process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(id) + ',"result":{"protocolVersion":"2024-11'); setInterval(() => {}, 1000); return; }
    if (c.delayInit) await delay(c.delayInit);
    result(id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "bx-stub", version: "0.0.1" } });
    return;
  }
  if (method === "ping") { result(id, {}); return; }
  if (method === "tools/list") {
    const tools = toolsFor(c, gen);
    const frame = { jsonrpc: "2.0", id: id, result: { tools: tools } };
    if (c.toolsErrorThenDie) { fail(id, c.toolsErrorMsg || "opaque boom BX"); setTimeout(() => process.exit(4), 150); return; }
    if (c.stderrFloodThenDie) { process.stderr.write("FLOODLINE-BX\n".repeat(2000)); await delay(150); process.exit(4); return; }
    if (c.garbageBeforeTools && !used.has("gbt")) { used.add("gbt"); for (let i = 0; i < 3; i++) process.stdout.write("GARBAGEBURST tools " + i + "\n"); }
    if (c.wrongIdFirst && !used.has("wid")) { used.add("wid"); send({ jsonrpc: "2.0", id: 99999, result: frame.result }); await delay(120); }
    if (c.delayTools) await delay(c.delayTools);
    if (c.dieOnTools) { await delay(c.dieOnTools === true ? 300 : c.dieOnTools); process.exit(4); }
    if (c.toolsError) { fail(id, c.toolsError); return; }
    if (c.splitTools && !used.has("split")) {
      used.add("split");
      const buf = Buffer.from(JSON.stringify(frame) + "\n", "utf8");
      let cut = Math.floor(buf.length / 2);
      if (c.splitUtf8) { const ix = buf.indexOf(0xc3); if (ix >= 0) cut = ix + 1; }
      process.stdout.write(buf.subarray(0, cut));
      await delay(c.splitDelayMs || 300);
      process.stdout.write(buf.subarray(cut));
      return;
    }
    result(id, frame.result);
    return;
  }
  if (method === "tools/call") {
    const name = req.params && req.params.name;
    if (name === "list_roblox_studios") {
      const payload = sessionsResult(c);
      if (c.sessionsError) { fail(id, c.sessionsError); return; }
      if (c.garbageBeforeSessions && !used.has("gbs")) { used.add("gbs"); process.stdout.write("STICKYTOKEN garbage\n"); }
      if (c.delaySessions) await delay(c.delaySessions);
      result(id, payload);
      if (c.dieAfterSessionsMs) setTimeout(() => process.exit(4), c.dieAfterSessionsMs);
      return;
    }
    result(id, { content: [{ type: "text", text: "{}" }] });
    return;
  }
  fail(id, "unknown method BX");
});
`;
function stubSource(stamp: string): string { return "#!/usr/bin/env node\n" + STUB_BODY.replace("__STAMP__", stamp); }

// ---------- H3 spawn registry + helpers ----------
// Real-timer exception: this suite exercises subprocess/timeout wall-clock
// behaviour against the platform clock (kill mid-flight, drip deadlines);
// fake timers cannot drive spawned stubs or sockets.
const trackedPids = new Set<number>();
const tmpRoots: string[] = [];
function track(pid: number | undefined): void { if (pid && pid > 0) trackedPids.add(pid); }
function killPid(pid: number): void { try { process.kill(pid, "SIGKILL"); } catch {} }
function pidAlive(pid: number): boolean {
  try { const s = readFileSync("/proc/" + pid + "/stat", "utf8"); const state = s.slice(s.lastIndexOf(")") + 2).split(" ")[0]; return state !== "Z" && state !== "X"; } catch { return false; }
}
function sleep(ms: number): Promise<void> { return new Promise<void>((resolve) => setTimeout(resolve, ms)); }
async function waitFor(fn: () => boolean, ms: number, label: string): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await sleep(10); }
  throw new Error("waitFor exceeded: " + label);
}
async function within<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("bound exceeded: " + label)), ms); });
  try { return await Promise.race([p, timeout]); } finally { if (timer) clearTimeout(timer); }
}
function obs(msg: string): void { console.log("BX-OBS " + msg); }
function mkTmp(prefix: string): string { const d = mkdtempSync(join(tmpdir(), prefix)); tmpRoots.push(d); return d; }
const stubDir = mkTmp("bx-stub-");
const STUB_JS = join(stubDir, "bx-stub.js");
writeFileSync(STUB_JS, stubSource(""));
const STUB_X = join(stubDir, "bx-helper");
writeFileSync(STUB_X, stubSource("X"));
chmodSync(STUB_X, 0o755);

interface Rig {
  broker: StudioMcpBroker;
  dir: string;
  cfgFile: string;
  cfg: Record<string, unknown>;
  countFile: string;
  pidFile: string;
  stampFile: string;
  env: NodeJS.ProcessEnv;
}
function writeCfg(r: Rig): void { writeFileSync(r.cfgFile, JSON.stringify(r.cfg)); }
function setCfg(r: Rig, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete r.cfg[k]; else r.cfg[k] = v; }
  writeCfg(r);
}
function pidLines(r: Rig): number[] {
  try { return readFileSync(r.pidFile, "utf8").split("\n").map((s) => Number(s.trim())).filter((n) => n > 0); } catch { return []; }
}
function countOf(r: Rig, method: string, gen?: number): number {
  try {
    const lines = readFileSync(r.countFile, "utf8").split("\n").filter(Boolean);
    const want = gen === undefined ? method + "@" : method + "@" + gen;
    return lines.filter((l) => l === want || (gen === undefined && l.startsWith(method + "@"))).length;
  } catch { return 0; }
}
function alivePids(r: Rig): number[] { return pidLines(r).filter(pidAlive); }
function sweepRig(r: Rig): void { for (const p of pidLines(r)) { track(p); killPid(p); } }
function makeRig(cfgPatch: Record<string, unknown> = {}, opts: { timeoutMs?: number; command?: string; args?: string[]; envPath?: string } = {}): Rig {
  const dir = mkTmp("bx-rig-");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    BX_CONFIG: join(dir, "cfg.json"),
    BX_COUNT: join(dir, "counts.txt"),
    BX_PID: join(dir, "pids.txt"),
    BX_STAMPFILE: join(dir, "stamps.txt"),
  };
  if (opts.envPath !== undefined) env.MADBLOX_STUDIO_MCP_PATH = opts.envPath;
  writeFileSync(env.BX_COUNT as string, "");
  writeFileSync(env.BX_PID as string, "");
  const rig: Rig = {
    broker: null as unknown as StudioMcpBroker, dir, cfgFile: env.BX_CONFIG as string,
    cfg: { gen: 1, sessions: [{ studio_id: "s1", name: "A" }, { studio_id: "s2", name: "B" }], ...cfgPatch },
    countFile: env.BX_COUNT as string, pidFile: env.BX_PID as string, stampFile: env.BX_STAMPFILE as string, env,
  };
  writeCfg(rig);
  const bOpts: ConstructorParameters<typeof StudioMcpBroker>[0] = {
    env, requestTimeoutMs: opts.timeoutMs ?? 2500,
    ...(opts.command ? { command: opts.command, args: opts.args ?? [] } : { command: process.execPath, args: [STUB_JS] }),
  };
  rig.broker = new StudioMcpBroker(bOpts);
  return rig;
}
async function stopRig(r: Rig): Promise<void> {
  try { await within(r.broker.stop(), 8000, "broker stop"); } catch {}
  sweepRig(r);
}
function codes(r: Rig): string[] { return r.broker.diagnostics().map((d) => d.code); }
function errDiags(r: Rig): Array<{ code: string; message: string }> { return r.broker.diagnostics().filter((d) => d.severity === "error"); }
async function waitPid(r: Rig): Promise<number> { await waitFor(() => pidLines(r).length > 0, 5000, "stub pid"); const p = pidLines(r)[pidLines(r).length - 1] as number; track(p); return p; }
async function waitPidCount(r: Rig, n: number): Promise<void> { await waitFor(() => pidLines(r).length >= n, 5000, "stub pid count " + n); for (const p of pidLines(r)) track(p); }
type JsonBody = Record<string, any>;
async function httpJson(url: string, init?: RequestInit): Promise<{ status: number; body: JsonBody }> {
  const res = await fetch(url, init);
  let body: JsonBody = {};
  try { body = (await res.json()) as JsonBody; } catch {}
  return { status: res.status, body };
}
function check(fails: string[], cond: boolean, label: string): void { if (!cond) fails.push(label); }
function finish(fails: string[]): void { assert.deepEqual(fails, [], "BTC defects: " + fails.join(" | ")); }

test.after(async () => {
  for (const p of trackedPids) killPid(p);
  await sleep(300);
  for (const p of trackedPids) killPid(p);
  await sleep(200);
  const left = [...trackedPids].filter(pidAlive);
  obs("leftover-pids=" + left.length + " " + left.join(","));
  for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
  obs("leftover-tmp=" + tmpRoots.filter((d) => existsSync(d)).length);
  assert.equal(left.length, 0, "leftover processes: " + left.join(","));
});
// ---------- BTC-1 kill mid-handshake ----------
test("BTC-1: helper killed mid-handshake (all variants)", async () => {
  const fails: string[] = [];
  const variants: Array<{ name: string; cfg: Record<string, unknown>; killDelayMs: number }> = [
    { name: "a-kill-before-byte", cfg: { delayInit: 60000 }, killDelayMs: 200 },
    { name: "b-half-frame", cfg: { halfInit: true }, killDelayMs: 300 },
    { name: "c-eof-after-init-req", cfg: { exitOnInit: true }, killDelayMs: 0 },
  ];
  for (const v of variants) {
    const rig = makeRig(v.cfg, { timeoutMs: 2500 });
    let http: BrokerHttpHandle | null = null;
    try {
      const t0 = Date.now();
      const started = rig.broker.start();
      if (v.killDelayMs > 0) {
        const pid = await within(waitPid(rig), 4000, v.name + " pid");
        await sleep(v.killDelayMs);
        killPid(pid);
      }
      await within(started, 6000, v.name + " start settle");
      const el = Date.now() - t0;
      const errs = errDiags(rig);
      obs("BTC-1 " + v.name + " elapsed=" + el + " state=" + rig.broker.state + " errs=" + errs.map((d) => d.code).join(",") + " alive=" + alivePids(rig).join(","));
      check(fails, el <= 5000, v.name + ": start exceeded 5000ms (" + el + ")");
      check(fails, rig.broker.state === "failed", v.name + ": state=" + rig.broker.state + " expected failed");
      check(fails, errs.length === 1 && errs[0]?.code === "HELPER_NOT_RESPONDING", v.name + ": expected exactly one HELPER_NOT_RESPONDING error, errs=" + errs.map((d) => d.code).join(","));
      check(fails, (errs[0]?.message ?? "").includes(process.execPath), v.name + ": diagnostic does not name helper path");
      let ltCode = "";
      try { await rig.broker.listTools(); } catch (e) { ltCode = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER:" + String(e); }
      check(fails, ltCode === "HELPER_NOT_RESPONDING", v.name + ": listTools code=" + ltCode);
      check(fails, rig.broker.state !== "starting", v.name + ": stuck starting");
      http = await startBrokerHttpServer(rig.broker, { port: 0 });
      const res = await httpJson(http.url + "/tools");
      check(fails, res.status === 503 && (res.body.error as JsonBody)?.code === "HELPER_NOT_RESPONDING", v.name + ": GET /tools=" + res.status + " code=" + JSON.stringify(res.body.error));
      await sleep(150);
      check(fails, alivePids(rig).length === 0, v.name + ": orphan pids " + alivePids(rig).join(","));
    } finally { await http?.close().catch(() => {}); await stopRig(rig); }
  }
  finish(fails);
});

// ---------- BTC-2 kill mid-tools/list ----------
test("BTC-2: helper killed mid-tools/list variants", async () => {
  const variants = ["a-sigkill", "b-rpc-error-then-die", "c-stderr-flood"] as const;
  const fails: string[] = [];
  for (const name of variants) {
    const rig = makeRig({}, { timeoutMs: 2500 });
    let http: BrokerHttpHandle | null = null;
    try {
      await rig.broker.start();
      check(fails, rig.broker.state === "ready", name + " setup state=" + rig.broker.state);
      await rig.broker.refreshSessions();
      // cache gen-1 cleanly first, then arm the hostile mode for the forced refresh
      const cached = await rig.broker.listTools();
      obs("BTC-2 " + name + " precache=" + cached.map((t) => t.name).join(",") + " state=" + rig.broker.state);
      const modeCfg: Record<string, unknown> =
        name === "b-rpc-error-then-die" ? { toolsErrorThenDie: true, toolsErrorMsg: "opaque boom BX" }
        : name === "c-stderr-flood" ? { stderrFloodThenDie: true }
        : { delayTools: 60000 };
      setCfg(rig, modeCfg);
      const forced = rig.broker.listTools(true).then(() => "resolved", (e: unknown) => e instanceof BrokerNotReadyError ? e.diagnostic.code + "|" + e.diagnostic.message : "OTHER|" + String(e));
      if (name === "a-sigkill") { await sleep(300); const pid = pidLines(rig)[pidLines(rig).length - 1] as number; killPid(pid); }
      const outcome = await within(forced, 6000, name + " forced settle");
      obs("BTC-2 " + name + " forced=" + String(outcome).slice(0, 300) + " state=" + rig.broker.state + " codes=" + codes(rig).join(","));
      check(fails, rig.broker.state === "failed", name + ": state=" + rig.broker.state + " expected failed");
      let unforced = "resolved";
      try { const t = await rig.broker.listTools(); unforced = "served:" + t.map((x) => x.name).join(","); } catch (e) { unforced = e instanceof BrokerNotReadyError ? "rejected:" + e.diagnostic.code : "OTHER"; }
      obs("BTC-2 " + name + " unforced=" + unforced);
      check(fails, unforced.startsWith("rejected:"), name + ": unforced after death = " + unforced + " (gen-1 served as live)");
      http = await startBrokerHttpServer(rig.broker, { port: 0 });
      const toolsRes = await httpJson(http.url + "/tools");
      const sessRes = await httpJson(http.url + "/sessions");
      obs("BTC-2 " + name + " GET/tools=" + toolsRes.status + " GET/sessions=" + sessRes.status + " sessions=" + JSON.stringify(sessRes.body.sessions));
      check(fails, toolsRes.status === 503, name + ": GET /tools=" + toolsRes.status + " expected 503");
      check(fails, sessRes.status === 200 && Array.isArray(sessRes.body.sessions) && (sessRes.body.sessions as unknown[]).length === 2, name + ": registry not retained on GET /sessions");
      if (name === "c-stderr-flood") check(fails, String(outcome).includes("FLOODLINE-BX") || codes(rig).join(" ").length > 0 && errDiags(rig)[0]?.message.includes("FLOODLINE-BX"), name + ": stderr tail not preserved in diagnostic");
    } finally { await http?.close().catch(() => {}); await stopRig(rig); }
  }
  finish(fails);
});

// ---------- BTC-3 idle death + mid-refresh death ----------
test("BTC-3: idle death and death between refresh legs", async () => {
  const fails: string[] = [];
  // (a) idle kill
  const rigA = makeRig({}, { timeoutMs: 2500 });
  let httpA: BrokerHttpHandle | null = null;
  try {
    await rigA.broker.start();
    await rigA.broker.refreshSessions();
    await rigA.broker.listTools();
    rigA.broker.selectSession("s1");
    const pid = await waitPid(rigA);
    killPid(pid);
    await waitFor(() => rigA.broker.state === "failed", 4000, "idle death state");
    await sleep(200);
    httpA = await startBrokerHttpServer(rigA.broker, { port: 0 });
    const health = await httpJson(httpA.url + "/health");
    const tools = await httpJson(httpA.url + "/tools");
    const sess = await httpJson(httpA.url + "/sessions");
    obs("BTC-3a state=" + rigA.broker.state + " codes=" + codes(rigA).join(",") + " tools=" + tools.status + " sess=" + sess.status + " sel=" + String(sess.body.selectedStudioId));
    check(fails, rigA.broker.state === "failed", "3a state=" + rigA.broker.state);
    check(fails, codes(rigA).includes("HELPER_NOT_RESPONDING"), "3a missing HELPER_NOT_RESPONDING");
    check(fails, tools.status === 503, "3a GET /tools=" + tools.status);
    check(fails, sess.status === 200 && sess.body.selectedStudioId === "s1", "3a registry/selection not retained");
    check(fails, health.status === 200, "3a health=" + health.status);
    let rejected = false; try { await rigA.broker.listTools(); } catch { rejected = true; }
    check(fails, rejected, "3a listTools served cached tools after idle death");
  } finally { await httpA?.close().catch(() => {}); await stopRig(rigA); }
  // (b) death between refreshAll legs: sessions leg commits new registry, tools leg dies
  const rigB = makeRig({}, { timeoutMs: 2500 });
  try {
    await rigB.broker.start();
    await rigB.broker.refreshSessions();
    await rigB.broker.listTools();
    rigB.broker.selectSession("s1");
    setCfg(rigB, { sessions: [{ studio_id: "s2", name: "B2" }], dieOnTools: 300 });
    let threw = "";
    try { await rigB.broker.refreshAll(); } catch (e) { threw = e instanceof BrokerNotReadyError ? e.diagnostic.code + "|" + e.diagnostic.message : String(e); }
    const reg = rigB.broker.registry.list().map((s) => s.studioId).join(",");
    let after = "resolved";
    try { const t = await rigB.broker.listTools(); after = "served:" + t.map((x) => x.name).join(","); } catch (e) { after = "rejected:" + (e instanceof BrokerNotReadyError ? e.diagnostic.code : "?"); }
    obs("BTC-3b threw=" + threw.slice(0, 250) + " state=" + rigB.broker.state + " registry=" + reg + " sel=" + String(rigB.broker.registry.selectedId()) + " after=" + after);
    check(fails, threw.length > 0, "3b refreshAll did not fail after mid-flight death");
    check(fails, !after.startsWith("served:"), "3b gen-1 tools served as live after death: " + after);
    check(fails, rigB.broker.state === "failed", "3b state=" + rigB.broker.state + " (new sessions presented with ready state)");
  } finally { await stopRig(rigB); }
  // (c) renderer leg: refresh snapshot carrying toolsError re-enables button once, shows tool-error, never blank
  const rc = await makeRenderer({}, { snapshot: async () => snap({ state: "failed", sessions: [{ studioId: "s2", name: "B2" }], tools: [], toolsError: "HELPER_NOT_RESPONDING: died mid-refresh" }) });
  await rc.els.get("refresh-button")!.dispatch("click");
  await settleDom();
  const toolsTextC = rc.els.get("tools")!.textContent;
  obs("BTC-3c tools=" + toolsTextC.slice(0, 160) + " btnDisabled=" + rc.els.get("refresh-button")!.disabled);
  check(fails, rc.els.get("refresh-button")!.disabled === false, "3c: refresh button not re-enabled after failed refresh");
  check(fails, toolsTextC.includes("tool-error") || toolsTextC.includes("Could not list tools"), "3c: #tools does not show tool-error line: " + JSON.stringify(toolsTextC.slice(0, 120)));
  check(fails, toolsTextC.trim().length > 0, "3c: #tools blank after failed refresh");
  finish(fails);
});

// ---------- BTC-4 garbage / half-frame storm ----------
test("BTC-4: transport garbage and half-frame storm", async () => {
  const fails: string[] = [];
  async function variant(name: string, cfg: Record<string, unknown>, phase: "init" | "tools"): Promise<void> {
    const rig = makeRig(cfg, { timeoutMs: 2500 });
    try {
      const t0 = Date.now();
      await within(rig.broker.start(), 6000, name + " start");
      let outcome = "state=" + rig.broker.state;
      if (rig.broker.state === "ready" && phase === "tools") {
        try {
          const t = await rig.broker.listTools(true);
          outcome += " tools=" + t.map((x) => (x.name) + ":" + (x.description ?? "")).join(",");
          if (cfg.splitUtf8) check(fails, t.some((x) => (x.description ?? "").includes("café")), name + ": split-UTF8 description corrupted: " + t.map((x) => x.description).join("|"));
        } catch (e) {
          const code = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER";
          outcome += " toolsRejected=" + code;
          check(fails, code === "HELPER_STALE_OR_INCOMPATIBLE" || code === "HELPER_NOT_RESPONDING", name + ": tools failure code=" + code);
        }
      } else if (rig.broker.state === "failed") {
        check(fails, codes(rig).includes("HELPER_NOT_RESPONDING") || codes(rig).includes("HELPER_STALE_OR_INCOMPATIBLE") || codes(rig).includes("HELPER_MISSING"), name + ": failed without pinned code, codes=" + codes(rig).join(","));
      }
      const el = Date.now() - t0;
      obs("BTC-4 " + name + " elapsed=" + el + " " + outcome + " codes=" + codes(rig).join(","));
      check(fails, el <= 5000, name + ": exceeded 5000ms");
      check(fails, rig.broker.state !== "starting", name + ": stuck starting");
      const allText = rig.broker.diagnostics().map((d) => d.message).join(" ");
      check(fails, !allText.includes("[object Object]"), name + ": [object Object] in diagnostics");
    } finally { await stopRig(rig); }
  }
  await variant("a-garbage50-then-valid", { garbageBeforeInit: 50 }, "tools");
  await variant("b-split-frame-gap", { splitTools: true, splitDelayMs: 300 }, "tools");
  await variant("c-split-utf8", { splitTools: true, splitUtf8: true, splitDelayMs: 300 }, "tools");
  await variant("d-wrong-id-then-correct", { wrongIdFirst: true }, "tools");
  await variant("e-garbage-before-tools", { garbageBeforeTools: true }, "tools");
  await variant("f-nul-1mib-then-eof", { garbageInitThenEof: true }, "init");
  // (g) truncated-JSON sessions text after a good registry exists
  const rigG = makeRig({}, { timeoutMs: 2500 });
  try {
    await rigG.broker.start();
    await rigG.broker.refreshSessions();
    rigG.broker.selectSession("s1");
    setCfg(rigG, { sessionsRaw: { content: [{ type: "text", text: '[{"studio_id":"x1","name":"trunc' }] } });
    let codeG = "";
    try { await rigG.broker.refreshSessions(); } catch (e) { codeG = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    obs("BTC-4g code=" + codeG + " registry=" + rigG.broker.registry.list().map((s) => s.studioId).join(",") + " sel=" + String(rigG.broker.registry.selectedId()));
    check(fails, codeG === "SESSION_LIST_PARSE_FAILED", "4g code=" + codeG);
    check(fails, rigG.broker.registry.list().length === 2 && rigG.broker.registry.selectedId() === "s1", "4g prior registry/selection not retained");
    check(fails, !codes(rigG).includes("NO_SESSIONS") || rigG.broker.registry.list().length > 0, "4g claimed NO_SESSIONS over retained registry");
  } finally { await stopRig(rigG); }
  // sticky transport-error leg: garbage during a successful sessions call must
  // not poison the detail of a later unrelated tools failure.
  const rigS = makeRig({ garbageBeforeSessions: true }, { timeoutMs: 2500 });
  try {
    await rigS.broker.start();
    let sessOk = true;
    try { await rigS.broker.refreshSessions(); } catch { sessOk = false; }
    obs("BTC-4-sticky sessionsOkAfterGarbage=" + sessOk + " state=" + rigS.broker.state);
    if (sessOk) {
      setCfg(rigS, { toolsError: "unrelated tools boom BX" });
      let msg = "";
      try { await rigS.broker.listTools(true); } catch (e) { msg = e instanceof BrokerNotReadyError ? e.diagnostic.message : String(e); }
      obs("BTC-4-sticky laterFailure=" + msg.slice(0, 300));
      check(fails, !msg.includes("STICKYTOKEN"), "4-sticky: earlier garbage STICKYTOKEN poisoned later failure detail");
    }
  } finally { await stopRig(rigS); }
  finish(fails);
});
// ---------- BTC-5 concurrent start/stop ----------
test("BTC-5: concurrent start/stop collisions", async () => {
  const fails: string[] = [];
  // (a) two overlapping start() - exactly one spawn expected
  const rigA = makeRig({ delayInit: 1500 }, { timeoutMs: 4000 });
  try {
    const p1 = rigA.broker.start();
    const p2 = rigA.broker.start();
    await within(Promise.all([p1, p2]), 8000, "5a settle");
    await waitPidCount(rigA, 1);
    const spawns = pidLines(rigA).length;
    obs("BTC-5a spawns=" + spawns + " state=" + rigA.broker.state + " alive=" + alivePids(rigA).join(","));
    check(fails, spawns === 1, "5a: double start spawned " + spawns + " helpers, expected 1");
  } finally { await stopRig(rigA); }
  const orphansA = alivePids(rigA);
  obs("BTC-5a after-stop alive=" + orphansA.join(","));
  check(fails, orphansA.length === 0, "5a: orphan helpers after stop " + orphansA.join(","));
  // (b) stop() 300ms into handshake - stop is last intent
  const rigB = makeRig({ delayInit: 1500 }, { timeoutMs: 4000 });
  try {
    const started = rigB.broker.start();
    await waitPid(rigB);
    await sleep(300);
    await within(rigB.broker.stop(), 5000, "5b stop");
    const stopState = rigB.broker.state;
    await within(started, 8000, "5b start settle");
    await sleep(200);
    obs("BTC-5b after-stop state=" + stopState + " final=" + rigB.broker.state + " alive=" + alivePids(rigB).join(",") + " spawns=" + pidLines(rigB).length);
    check(fails, rigB.broker.state === "stopped", "5b: stop-during-start lost, final state=" + rigB.broker.state);
    check(fails, alivePids(rigB).length === 0, "5b: helper alive after stop intent " + alivePids(rigB).join(","));
  } finally { await stopRig(rigB); }
  // (d) stop();stop();start() rapid on ready broker
  const rigD = makeRig({}, { timeoutMs: 2500 });
  try {
    await rigD.broker.start();
    const s1 = rigD.broker.stop();
    const s2 = rigD.broker.stop();
    const st = rigD.broker.start();
    await within(Promise.all([s1, s2, st]), 8000, "5d settle");
    await sleep(300);
    obs("BTC-5d state=" + rigD.broker.state + " alive=" + alivePids(rigD).join(",") + " spawns=" + pidLines(rigD).length);
    check(fails, rigD.broker.state === "ready", "5d state=" + rigD.broker.state);
    check(fails, alivePids(rigD).length === 1, "5d alive helpers=" + alivePids(rigD).length + " expected 1");
  } finally { await stopRig(rigD); }
  // (c) start() while stop close in flight (wedged stub ignores close)
  const rigC = makeRig({ ignoreSigterm: true, ignoreClose: true }, { timeoutMs: 1500 });
  try {
    await rigC.broker.start();
    const stopP = rigC.broker.stop();
    await sleep(150);
    const startP = rigC.broker.start();
    await within(Promise.allSettled([stopP, startP]), 10000, "5c settle");
    await sleep(300);
    obs("BTC-5c state=" + rigC.broker.state + " alive=" + alivePids(rigC).join(",") + " spawns=" + pidLines(rigC).length);
    check(fails, alivePids(rigC).length <= 1, "5c: wedged-stop + start left " + alivePids(rigC).length + " helpers alive");
  } finally { await stopRig(rigC); }
  finish(fails);
});

// ---------- BTC-6 concurrent refresh collisions ----------
test("BTC-6: concurrent refresh/select/listTools collisions", async () => {
  const fails: string[] = [];
  const rig = makeRig({ delayTools: 800, delaySessions: 800 }, { timeoutMs: 4000 });
  let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start();
    setCfg(rig, { delayTools: 0, delaySessions: 0 });
    await rig.broker.refreshSessions();
    await rig.broker.listTools(true);
    const cS0 = countOf(rig, "tools/call");
    const cT0 = countOf(rig, "tools/list");
    setCfg(rig, { delayTools: 800, delaySessions: 800 });
    const p1 = rig.broker.refreshAll().catch((e: unknown) => "err:" + String(e));
    const p2 = rig.broker.refreshAll().catch((e: unknown) => "err:" + String(e));
    const [r1, r2] = await within(Promise.all([p1, p2]), 9000, "6a refreshAll pair");
    const dS = countOf(rig, "tools/call") - cS0;
    const dT = countOf(rig, "tools/list") - cT0;
    obs("BTC-6a broker-pair deltaSessionsCalls=" + dS + " deltaTools=" + dT + " identical=" + (JSON.stringify(r1) === JSON.stringify(r2)));
    check(fails, dT === 1, "6a: overlapping refreshAll tools/list round-trips=" + dT + " expected 1");
    check(fails, dS === 1, "6a: overlapping refreshAll list_roblox_studios round-trips=" + dS + " expected 1");
    // (b) third refresh after settle = fresh round-trips
    setCfg(rig, { delayTools: 0, delaySessions: 0 });
    await rig.broker.refreshAll();
    check(fails, countOf(rig, "tools/list") - cT0 === dT + 1, "6b: post-settle refresh did not add exactly one tools round-trip");
    // (d) GET /tools?refresh=1 racing POST /refresh over HTTP
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const iT0 = countOf(rig, "tools/list");
    const iS0 = countOf(rig, "tools/call");
    setCfg(rig, { delayTools: 800, delaySessions: 800 });
    const [g1, g2] = await within(Promise.all([
      httpJson(http.url + "/tools?refresh=1"),
      httpJson(http.url + "/refresh", { method: "POST" }),
    ]), 9000, "6d http race");
    obs("BTC-6d http race statuses=" + g1.status + "/" + g2.status + " deltaTools=" + (countOf(rig, "tools/list") - iT0) + " deltaSessions=" + (countOf(rig, "tools/call") - iS0));
    check(fails, countOf(rig, "tools/list") - iT0 === 1, "6d: racing GET?refresh + POST /refresh tools round-trips=" + (countOf(rig, "tools/list") - iT0) + " expected 1");
    setCfg(rig, { delayTools: 0, delaySessions: 0 });
    // (c) select during in-flight refresh whose fixture swaps A->B
    await rig.broker.refreshSessions();
    rig.broker.selectSession("s1");
    setCfg(rig, { delaySessions: 800, sessions: [{ studio_id: "s2", name: "B" }] });
    const refr = rig.broker.refreshSessions().catch((e: unknown) => "err:" + String(e));
    await sleep(300);
    const selA = rig.broker.selectSession("s1");
    await within(refr, 6000, "6c refresh");
    const selB = rig.broker.selectSession("s2");
    obs("BTC-6c selA-during=" + selA + " settledRegistry=" + rig.broker.registry.list().map((s) => s.studioId).join(",") + " selNow=" + String(rig.broker.registry.selectedId()) + " selB-after=" + selB);
    check(fails, rig.broker.registry.selectedId() !== "s1", "6c: settled snapshot claims vanished s1 selected");
    check(fails, selB === true && rig.broker.registry.selectedId() === "s2", "6c: select of surviving s2 after settle failed");
  } finally { await http?.close().catch(() => {}); await stopRig(rig); }
  finish(fails);
});

// ---------- raw socket helpers (H5) ----------
interface RawResult { status: number; text: string; elapsed: number; }
function statusOf(text: string): number { const m = /^HTTP\/1\.[01] (\d{3})/.exec(text); return m ? Number(m[1]) : 0; }
function rawSend(port: number, payload: string | Buffer, opts: { readMs?: number; halfClose?: boolean } = {}): Promise<RawResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock: Socket = netConnect(port, "127.0.0.1", () => { sock.write(payload); if (opts.halfClose) sock.end(); });
    let text = "";
    const done = (): void => { try { sock.destroy(); } catch {} resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); };
    const timer = setTimeout(done, opts.readMs ?? 6000);
    sock.on("data", (d: Buffer) => { text += d.toString("utf8"); const doneAll = (): boolean => {
      const headEnd = text.indexOf("\r\n\r\n"); if (headEnd < 0) return false;
      const m = /content-length: (\d+)/i.exec(text.slice(0, headEnd)); if (!m) return false;
      return text.length >= headEnd + 4 + Number(m[1]);
    }; if (doneAll()) { clearTimeout(timer); done(); } });
    sock.on("close", () => { clearTimeout(timer); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); });
    sock.on("error", () => { clearTimeout(timer); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); });
  });
}
async function grabPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = netServer();
  await new Promise<void>((res, rej) => { srv.once("error", rej); srv.listen(0, "127.0.0.1", () => res()); });
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, close: () => new Promise<void>((res) => srv.close(() => res())) };
}

// ---------- BTC-7 port grabbed / second instance ----------
test("BTC-7: port grabbed between probe and bind (direct leg)", async () => {
  const fails: string[] = [];
  const rig = makeRig({}, { timeoutMs: 2500 });
  const grab = await grabPort();
  track(undefined);
  try {
    await rig.broker.start();
    let errCode = "";
    let errMsg = "";
    try { await startBrokerHttpServer(rig.broker, { port: grab.port }); } catch (e) {
      errCode = (e as { code?: string }).code ?? "";
      errMsg = e instanceof Error ? e.message : String(e);
    }
    obs("BTC-7d grabbedPort=" + grab.port + " errCode=" + errCode + " msg=" + errMsg + " brokerState=" + rig.broker.state);
    check(fails, /EADDRINUSE/.test(errMsg) || errCode === "EADDRINUSE", "7d: rejection lacks identifiable EADDRINUSE: " + errMsg);
    check(fails, errCode === "EADDRINUSE", "7d: rejected promise has no .code contract (code=" + JSON.stringify(errCode) + ")");
    await sleep(150);
    check(fails, alivePids(rig).length === 1, "7d: helper orphaned/lost after bind failure, alive=" + alivePids(rig).join(","));
  } finally { await grab.close(); await stopRig(rig); }
  finish(fails);
});

// ---------- BTC-8 forged Host/Origin matrix ----------
test("BTC-8: forged Host/Origin matrix", async () => {
  const fails: string[] = [];
  const rig = makeRig({}, { timeoutMs: 2500 });
  let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start();
    await rig.broker.refreshSessions();
    rig.broker.selectSession("s1");
    await rig.broker.listTools();
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const port = http.port;
    const get = (hostLine: string | null, originLine?: string, version = "HTTP/1.1"): Promise<RawResult> => {
      let raw = "GET /tools " + version + "\r\n";
      if (hostLine !== null) raw += "Host: " + hostLine + "\r\n";
      if (originLine !== undefined) raw += "Origin: " + originLine + "\r\n";
      raw += "Connection: close\r\n\r\n";
      return rawSend(port, raw, { readMs: 4000 });
    };
    const row = async (label: string, expected: number, p: Promise<RawResult>): Promise<number> => {
      const r = await p;
      obs("BTC-8 " + label + " status=" + r.status + " expected=" + expected);
      check(fails, r.status === expected, "8-" + label + ": status=" + r.status + " expected " + expected);
      return r.status;
    };
    await row("1-missing-host-http10", 403, get(null, undefined, "HTTP/1.0"));
    await row("2-loopback-port", 200, get("127.0.0.1:" + port));
    await row("3-LOCALHOST", 200, get("LOCALHOST:" + port));
    await row("3b-LocalHost", 200, get("LocalHost:" + port));
    await row("4-wrong-port", 403, get("localhost:99999"));
    await row("5-at-evil", 403, get("127.0.0.1:" + port + "@evil.example"));
    await row("6-port-extra", 403, get("127.0.0.1:43117:extra"));
    await row("7-empty-port", 403, get("127.0.0.1:"));
    await row("8-bracket-v6", 200, get("[::1]:" + port));
    const row9Status = await row("9-expanded-v6", 200, get("[0:0:0:0:0:0:0:1]:" + port));
    await row("10-unbracketed-v6", 403, get("::1"));
    const r11 = await get("localhost.");
    const r23 = await get("127.0.0.1:" + port, "http://localhost.:" + port);
    obs("BTC-8 11-trailing-dot status=" + r11.status + " 23-origin-dot status=" + r23.status);
    check(fails, (r11.status === 200) === (r23.status === 200), "8-11/23: trailing-dot Host/Origin decisions inconsistent (" + r11.status + " vs " + r23.status + ")");
    await row("12-ows-host", 200, get(" 127.0.0.1:" + port + " "));
    await row("13-origin-missing", 200, get("127.0.0.1:" + port));
    await row("14-origin-loopback", 200, get("127.0.0.1:" + port, "http://127.0.0.1:" + port));
    await row("15-origin-LOCALHOST", 200, get("127.0.0.1:" + port, "http://LOCALHOST:" + port));
    await row("16-origin-null", 403, get("127.0.0.1:" + port, "null"));
    await row("17-origin-at-evil", 403, get("127.0.0.1:" + port, "http://127.0.0.1:" + port + "@evil.example"));
    await row("18-origin-tab-at", 403, get("127.0.0.1:" + port, "http://evil.example%09@127.0.0.1:" + port));
    await row("19-origin-scheme-relative", 403, get("127.0.0.1:" + port, "//127.0.0.1:" + port));
    await row("20-origin-v6", 200, get("127.0.0.1:" + port, "http://[::1]:" + port));
    const r21 = await get("127.0.0.1:" + port, "http://0:0:0:0:0:0:0:1:" + port);
    obs("BTC-8 21-origin-expanded-v6 status=" + r21.status + " row9Observed=" + row9Status + " (consistency required)");
    check(fails, (r21.status === 200) === (row9Status === 200), "8-21: origin expanded-v6 decision inconsistent with row9 Host decision (" + r21.status + " vs " + row9Status + ")");
    await row("22-origin-file", 403, get("127.0.0.1:" + port, "file://"));
    await row("24-origin-shorthand-127.1", 403, get("127.0.0.1:" + port, "http://127.1:" + port));
    await row("plain-evil-host", 403, get("evil.example"));
    // forged select must not mutate selection (row-5 style trick)
    const selBody = JSON.stringify({ studioId: "s2" });
    const forged = await rawSend(port, "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "@evil.example\r\nContent-Type: application/json\r\nContent-Length: " + selBody.length + "\r\nConnection: close\r\n\r\n" + selBody, { readMs: 4000 });
    obs("BTC-8 forged-select status=" + forged.status + " selectedNow=" + String(rig.broker.registry.selectedId()));
    check(fails, forged.status === 403 && rig.broker.registry.selectedId() === "s1", "8-forged-select mutated state or passed: status=" + forged.status + " sel=" + String(rig.broker.registry.selectedId()));
    // non-loopback binds refused before binding
    for (const h of ["0.0.0.0", "LOCALHOST", "[::1]"]) {
      let refused = false;
      try { const hh = await startBrokerHttpServer(rig.broker, { port: 0, host: h }); await hh.close(); } catch { refused = true; }
      obs("BTC-8 bind host=" + h + " refused=" + refused);
      check(fails, refused, "8-bind: host " + h + " was not refused before binding");
    }
    const v6addr = http.server.address();
    obs("BTC-8 bound=" + http.host + ":" + http.port + " addr=" + JSON.stringify(v6addr));
    check(fails, http.host === "127.0.0.1", "8-bind: default bind host=" + http.host);
  } finally { await http?.close().catch(() => {}); await stopRig(rig); }
  finish(fails);
});
// ---------- BTC-9 slow-drip + oversized bodies ----------
function exactBody(total: number): string {
  const base = '{"studioId":"s1","pad":"';
  const tail = '"}';
  const need = total - base.length - tail.length;
  return base + "x".repeat(need) + tail;
}
function dripRequest(port: number, opts: { headers: string; byteEveryMs: number; totalBytes: number; maxMs: number }): Promise<RawResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock: Socket = netConnect(port, "127.0.0.1", () => sock.write(opts.headers));
    let text = "";
    let sent = 0;
    let finished = false;
    const finishDrip = (): void => { if (finished) return; finished = true; clearInterval(iv); try { sock.destroy(); } catch {} resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); };
    const iv = setInterval(() => {
      if (Date.now() - t0 > opts.maxMs) { finishDrip(); return; }
      if (sent < opts.totalBytes) { sock.write("x"); sent++; }
    }, opts.byteEveryMs);
    sock.on("data", (d: Buffer) => { text += d.toString("utf8"); if (text.indexOf("\r\n\r\n") >= 0 && /content-length/i.test(text)) {
      const headEnd = text.indexOf("\r\n\r\n"); const m = /content-length: (\d+)/i.exec(text.slice(0, headEnd));
      if (m && text.length >= headEnd + 4 + Number(m[1])) finishDrip();
    } });
    sock.on("close", finishDrip);
    sock.on("error", finishDrip);
  });
}
test("BTC-9: slow-drip and oversized bodies at byte/deadline boundaries", async () => {
  const fails: string[] = [];
  const rig = makeRig({}, { timeoutMs: 2500 });
  let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start();
    await rig.broker.refreshSessions();
    http = await startBrokerHttpServer(rig.broker, { port: 0, bodyTimeoutMs: 400 });
    const port = http.port;
    const post = (body: string, chunked = false): Promise<RawResult> => {
      const head = chunked
        ? "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        : "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Type: application/json\r\nContent-Length: " + Buffer.byteLength(body) + "\r\nConnection: close\r\n\r\n";
      const payload = chunked ? Buffer.byteLength(body).toString(16) + "\r\n" + body + "\r\n0\r\n\r\n" : body;
      return rawSend(port, payload.length && !chunked ? head + payload : head + payload, { readMs: 5000 });
    };
    for (const n of [65535, 65536]) {
      const r = await post(exactBody(n));
      obs("BTC-9 cl-len-" + n + " status=" + r.status + " body=" + r.text.slice(r.text.indexOf("\r\n\r\n"), r.text.indexOf("\r\n\r\n") + 140));
      check(fails, r.status === 200, "9a: CL body " + n + " bytes status=" + r.status + " expected routed 200");
    }
    const big = await post(exactBody(65537));
    obs("BTC-9 cl-len-65537 status=" + big.status + " elapsed=" + big.elapsed + " body=" + big.text.slice(big.text.indexOf("\r\n\r\n"), big.text.indexOf("\r\n\r\n") + 200));
    check(fails, big.status === 400 && big.text.includes("too large"), "9a: 65537 CL status=" + big.status + " expected 400 too large");
    const bigCh = await post(exactBody(65537), true);
    obs("BTC-9 chunked-65537 status=" + bigCh.status + " body=" + bigCh.text.slice(bigCh.text.indexOf("\r\n\r\n"), bigCh.text.indexOf("\r\n\r\n") + 200));
    check(fails, bigCh.status === 400 && bigCh.text.includes("too large"), "9a: 65537 chunked status=" + bigCh.status + " expected 400 too large");
    const okCh = await post(exactBody(65536), true);
    obs("BTC-9 chunked-65536 status=" + okCh.status);
    check(fails, okCh.status === 200, "9a: 65536 chunked status=" + okCh.status + " expected 200");
    // drip past deadline (400ms): 1 byte / 100ms
    const drip = await dripRequest(port, { headers: "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Type: application/json\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n", byteEveryMs: 100, totalBytes: 100, maxMs: 3000 });
    obs("BTC-9 drip-past-deadline status=" + drip.status + " elapsed=" + drip.elapsed + " body=" + drip.text.slice(drip.text.indexOf("\r\n\r\n"), drip.text.indexOf("\r\n\r\n") + 200));
    check(fails, drip.status === 400 && drip.text.includes("timed out"), "9b: drip past deadline status=" + drip.status + " expected 400 timed out");
    check(fails, drip.elapsed <= 400 + 600, "9b: drip response at " + drip.elapsed + "ms, deadline+slack exceeded");
    // drip completing just before deadline: all but last byte, last byte at ~300ms
    const nearBody = exactBody(200);
    const near = await new Promise<RawResult>((resolve) => {
      const t0 = Date.now(); const sock: Socket = netConnect(port, "127.0.0.1", () => {
        sock.write("POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Type: application/json\r\nContent-Length: " + Buffer.byteLength(nearBody) + "\r\nConnection: close\r\n\r\n" + nearBody.slice(0, -1));
        setTimeout(() => sock.write(nearBody.slice(-1)), 280);
      });
      let text = "";
      const to = setTimeout(() => { sock.destroy(); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); }, 4000);
      sock.on("data", (d: Buffer) => { text += d.toString("utf8"); if (statusOf(text) > 0 && text.indexOf("\r\n\r\n") >= 0) { const he = text.indexOf("\r\n\r\n"); const m = /content-length: (\d+)/i.exec(text.slice(0, he)); if (m && text.length >= he + 4 + Number(m[1])) { clearTimeout(to); sock.destroy(); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); } } });
      sock.on("error", () => { clearTimeout(to); resolve({ status: statusOf(text), text, elapsed: Date.now() - t0 }); });
    });
    obs("BTC-9 drip-before-deadline status=" + near.status + " elapsed=" + near.elapsed);
    check(fails, near.status === 200, "9b: body completing before deadline status=" + near.status + " expected 200");
    // (c) declare 65537, send 65536, stall -> bounded 400 (timeout), server alive
    const stallBody = exactBody(65536);
    const stall = await rawSend(port, "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Type: application/json\r\nContent-Length: 65537\r\nConnection: close\r\n\r\n" + stallBody, { readMs: 3000 });
    obs("BTC-9 stall status=" + stall.status + " elapsed=" + stall.elapsed);
    check(fails, stall.status === 400 && stall.elapsed <= 2000, "9c: stalled oversize status=" + stall.status + " elapsed=" + stall.elapsed + " expected bounded 400");
    // (d) GET /tools with oversize body, then reuse same socket for GET /health
    const getBody = "x".repeat(70000);
    const reuse = await new Promise<{ first: number; second: number; text: string }>((resolve) => {
      const sock: Socket = netConnect(port, "127.0.0.1", () => {
        sock.write("GET /tools HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nContent-Length: " + getBody.length + "\r\n\r\n" + getBody);
      });
      let buf = ""; let first = 0; let second = 0; let sentSecond = false;
      const to = setTimeout(() => { sock.destroy(); resolve({ first, second, text: buf.slice(0, 400) }); }, 6000);
      sock.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        if (first === 0) first = statusOf(buf);
        if (!sentSecond && first === 200) {
          const he = buf.indexOf("\r\n\r\n"); const m = /content-length: (\d+)/i.exec(buf.slice(0, he));
          if (m && buf.length >= he + 4 + Number(m[1])) {
            sentSecond = true;
            const firstLen = he + 4 + Number(m[1]);
            buf = buf.slice(firstLen);
            sock.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\nConnection: close\r\n\r\n");
          }
        } else if (sentSecond) {
          second = statusOf(buf);
          if (second > 0) { clearTimeout(to); sock.destroy(); resolve({ first, second, text: buf.slice(0, 400) }); }
        }
      });
      sock.on("error", () => { clearTimeout(to); resolve({ first, second, text: buf.slice(0, 400) }); });
      sock.on("close", () => { clearTimeout(to); resolve({ first, second, text: buf.slice(0, 400) }); });
    });
    obs("BTC-9 get-with-body first=" + reuse.first + " reusedHealth=" + reuse.second + " text=" + reuse.text.slice(0, 200));
    check(fails, reuse.first === 200, "9d: GET /tools with body status=" + reuse.first);
    check(fails, reuse.second === 200, "9d: socket reuse after unread GET body got status=" + reuse.second + " (body poisoned next request)");
    const health = await httpJson(http.url + "/health");
    check(fails, health.status === 200, "9e: health after hostile bodies=" + health.status);
  } finally { await http?.close().catch(() => {}); await stopRig(rig); }
  // fd/socket leak: 20 timed-out drips against a short-deadline server
  const rig2 = makeRig({}, { timeoutMs: 2500 });
  let http2: BrokerHttpHandle | null = null;
  try {
    await rig2.broker.start();
    await rig2.broker.refreshSessions();
    http2 = await startBrokerHttpServer(rig2.broker, { port: 0, bodyTimeoutMs: 150 });
    const fdCount = (): number => { try { return readdirSync("/proc/self/fd").length; } catch { return -1; } };
    await sleep(200);
    const before = fdCount();
    let timeouts = 0;
    for (let i = 0; i < 20; i++) {
      const r = await dripRequest(http2.port, { headers: "POST /sessions/select HTTP/1.1\r\nHost: 127.0.0.1:" + http2.port + "\r\nContent-Type: application/json\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n", byteEveryMs: 60, totalBytes: 50, maxMs: 2500 });
      if (r.status === 400) timeouts++;
    }
    await sleep(300);
    const after = fdCount();
    const health = await httpJson(http2.url + "/health");
    obs("BTC-9 fd before=" + before + " after20drips=" + after + " timeouts=" + timeouts + "/20 health=" + health.status);
    check(fails, timeouts === 20, "9e: only " + timeouts + "/20 drips timed out with 400");
    check(fails, before < 0 || after - before <= 4, "9e: fd leak across drips before=" + before + " after=" + after);
    check(fails, health.status === 200, "9e: health after drip storm=" + health.status);
  } finally { await http2?.close().catch(() => {}); await stopRig(rig2); }
  finish(fails);
});

// ---------- BTC-10 timeout boundary values ----------
test("BTC-10: timeout values at exact boundaries", async () => {
  const fails: string[] = [];
  const envCases: Array<{ raw: string | undefined; valid: boolean; diag: boolean }> = [
    { raw: "0", valid: false, diag: true }, { raw: "-1", valid: false, diag: true },
    { raw: "1", valid: true, diag: false }, { raw: "2147483647", valid: true, diag: false },
    { raw: "2147483648", valid: false, diag: true }, { raw: "Infinity", valid: false, diag: true },
    { raw: "NaN", valid: false, diag: true }, { raw: "abc", valid: false, diag: true },
    { raw: "", valid: false, diag: false }, { raw: "   ", valid: false, diag: false }, { raw: undefined, valid: false, diag: false },
  ];
  for (const c of envCases) {
    const p = parseBrokerTimeoutMs(c.raw);
    obs("BTC-10 env raw=" + JSON.stringify(c.raw) + " timeoutMs=" + String(p.timeoutMs) + " diag=" + (p.diagnostic?.code ?? "null"));
    check(fails, (p.diagnostic !== null) === c.diag, "10-env " + JSON.stringify(c.raw) + ": diag=" + (p.diagnostic?.code ?? "null") + " expected diag=" + c.diag);
    if (c.valid) check(fails, p.timeoutMs !== undefined, "10-env " + c.raw + ": valid value rejected");
    if (c.diag) check(fails, (p.diagnostic?.message ?? "").includes("falling back to 5000"), "10-env " + JSON.stringify(c.raw) + ": diagnostic does not name 5000 fallback");
  }
  for (const raw of [" 1e3 ", "0x10", "0.5", "1.5"]) {
    const p = parseBrokerTimeoutMs(raw);
    obs("BTC-10 env-exotic raw=" + JSON.stringify(raw) + " timeoutMs=" + String(p.timeoutMs) + " diag=" + (p.diagnostic?.code ?? "null"));
  }
  // constructor requestTimeoutMs
  const ctorCases: Array<{ v: number; diag: boolean }> = [
    { v: 0, diag: true }, { v: -1, diag: true }, { v: Number.NaN, diag: true },
    { v: Number.POSITIVE_INFINITY, diag: true }, { v: 2147483648, diag: true },
    { v: 2147483647, diag: false }, { v: 1, diag: false }, { v: 0.5, diag: false },
  ];
  for (const c of ctorCases) {
    const b = new StudioMcpBroker({ command: process.execPath, args: [STUB_JS], requestTimeoutMs: c.v, env: { PATH: process.env.PATH ?? "" } });
    obs("BTC-10 ctor v=" + String(c.v) + " diag=" + (b.timeoutDiagnostic?.code ?? "null"));
    check(fails, (b.timeoutDiagnostic !== null) === c.diag, "10-ctor " + String(c.v) + ": diag=" + (b.timeoutDiagnostic?.code ?? "null") + " expected diag=" + c.diag);
  }
  // 2147483647 accepted: stub answering at 300ms must succeed (no clamp-to-1ms)
  const rigMax = makeRig({ delayTools: 300 }, { timeoutMs: 2147483647 });
  try {
    await rigMax.broker.start();
    const tools = await within(rigMax.broker.listTools(), 5000, "10 max tools");
    obs("BTC-10 maxTimeout tools=" + tools.map((t) => t.name).join(",") + " state=" + rigMax.broker.state);
    check(fails, rigMax.broker.state === "ready" && tools.length > 0, "10: 2147483647 clamped/faked timeout");
    check(fails, rigMax.broker.timeoutDiagnostic === null, "10: 2147483647 wrongly diagnosed");
  } finally { await stopRig(rigMax); }
  // 1ms valid: immediate HELPER_NOT_RESPONDING
  const rig1 = makeRig({ delayInit: 300 }, { timeoutMs: 1 });
  try {
    const t0 = Date.now();
    await within(rig1.broker.start(), 4000, "10 1ms start");
    obs("BTC-10 1ms elapsed=" + (Date.now() - t0) + " state=" + rig1.broker.state + " codes=" + codes(rig1).join(","));
    check(fails, rig1.broker.state === "failed" && codes(rig1).includes("HELPER_NOT_RESPONDING"), "10: 1ms did not produce immediate HELPER_NOT_RESPONDING");
  } finally { await stopRig(rig1); }
  // HTTP bodyTimeoutMs validation
  const rigH = makeRig({}, { timeoutMs: 2500 });
  try {
    await rigH.broker.start();
    for (const v of [0, -1, 2147483648, Number.NaN]) {
      const h = await startBrokerHttpServer(rigH.broker, { port: 0, bodyTimeoutMs: v });
      const d = await httpJson(h.url + "/diagnostics");
      const has = JSON.stringify(d.body).includes("BODY_TIMEOUT_INVALID");
      obs("BTC-10 http bodyTimeoutMs=" + String(v) + " diagCode=" + (h.bodyTimeoutDiagnostic?.code ?? "null") + " inDiagnostics=" + has);
      check(fails, h.bodyTimeoutDiagnostic?.code === "BODY_TIMEOUT_INVALID" && has, "10-http " + String(v) + ": BODY_TIMEOUT_INVALID missing");
      await h.close();
    }
    const hOk = await startBrokerHttpServer(rigH.broker, { port: 0, bodyTimeoutMs: 2147483647 });
    check(fails, hOk.bodyTimeoutDiagnostic === null, "10-http 2147483647 wrongly diagnosed");
    await hOk.close();
  } finally { await stopRig(rigH); }
  finish(fails);
});
// ---------- CLI child spawner (H3/H9/H10) ----------
interface CliResult { status: number | null; signal: string | null; out: string; err: string; elapsed: number; pid: number; timedOut: boolean; }
function runCli(env: Record<string, string>, opts: { timeoutMs?: number; signal?: string; signalAtMs?: number } = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child: ChildProcess = spawn(process.execPath, [CLI_JS], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    track(child.pid);
    let out = ""; let err = ""; let timedOut = false; let done = false;
    const timer = setTimeout(() => { timedOut = true; try { if (child.pid) child.kill("SIGKILL"); } catch {} }, opts.timeoutMs ?? 20000);
    let sigTimer: NodeJS.Timeout | undefined;
    if (opts.signal && opts.signalAtMs !== undefined) sigTimer = setTimeout(() => { try { if (child.pid) process.kill(child.pid, opts.signal as NodeJS.Signals); } catch {} }, opts.signalAtMs);
    child.stdout?.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { err += d.toString("utf8"); });
    child.on("error", () => { if (!done) { done = true; clearTimeout(timer); if (sigTimer) clearTimeout(sigTimer); resolve({ status: null, signal: null, out, err, elapsed: Date.now() - t0, pid: child.pid ?? -1, timedOut }); } });
    child.on("close", (code, signal) => { if (!done) { done = true; clearTimeout(timer); if (sigTimer) clearTimeout(sigTimer); resolve({ status: code, signal, out, err, elapsed: Date.now() - t0, pid: child.pid ?? -1, timedOut }); } });
  });
}
function cliEnvFor(cfgPatch: Record<string, unknown>, extra: Record<string, string> = {}): { env: Record<string, string>; dir: string; pidFile: string; countFile: string; cfgFile: string } {
  const dir = mkTmp("bx-cli-");
  const cfgFile = join(dir, "cfg.json");
  writeFileSync(cfgFile, JSON.stringify({ gen: 1, sessions: [{ studio_id: "s1", name: "A" }], ...cfgPatch }));
  const pidFile = join(dir, "pids.txt"); writeFileSync(pidFile, "");
  const countFile = join(dir, "counts.txt"); writeFileSync(countFile, "");
  const env: Record<string, string> = {
    BX_CONFIG: cfgFile, BX_COUNT: countFile, BX_PID: pidFile, BX_STAMPFILE: join(dir, "stamps.txt"),
    MADBLOX_STUDIO_MCP_CMD: process.execPath + " " + STUB_JS, ...extra,
  };
  return { env, dir, pidFile, countFile, cfgFile };
}
function cliPids(pidFile: string): number[] { try { return readFileSync(pidFile, "utf8").split("\n").map((s) => Number(s.trim())).filter((n) => n > 0); } catch { return []; } }

// ---------- BTC-11 environment garbage combos ----------
test("BTC-11: environment garbage combos (CLI + probe legs)", async () => {
  const fails: string[] = [];
  // probeHost PATH override matrix (executable shebang stub)
  const spaced = join(stubDir, " helper with spaces");
  copyFileSync(STUB_X, spaced); chmodSync(spaced, 0o755);
  const probeCases: Array<{ name: string; raw: string; expectExec: boolean }> = [
    { name: "ws-padded", raw: "  " + STUB_X + "  ", expectExec: true },
    { name: "crlf-tail", raw: STUB_X + "\r\n", expectExec: true },
    { name: "leading-space-basename", raw: spaced, expectExec: true },
    { name: "embedded-quotes", raw: '"' + STUB_X + '"', expectExec: false },
    { name: "interior-newline-junk", raw: STUB_X + "\n/junk", expectExec: false },
  ];
  for (const c of probeCases) {
    const probe = probeHost({ PATH: process.env.PATH ?? "", MADBLOX_STUDIO_MCP_PATH: c.raw });
    obs("BTC-11 probe " + c.name + " helperPath=" + String(probe.helperPath) + " exec=" + probe.helperExecutable + " exists=" + probe.helperExists);
    check(fails, probe.helperExecutable === c.expectExec, "11-probe " + c.name + ": executable=" + probe.helperExecutable + " expected " + c.expectExec);
    if (!c.expectExec) check(fails, probe.helperPath !== null && probe.helperPath.length > 0, "11-probe " + c.name + ": no named path in probe");
  }
  const wsOnly = probeHost({ PATH: "", MADBLOX_STUDIO_MCP_PATH: "   " });
  obs("BTC-11 probe ws-only override=" + String(wsOnly.overridePath) + " helper=" + String(wsOnly.helperPath));
  check(fails, wsOnly.overridePath === null, "11: whitespace-only PATH override not treated as unset");
  // broker spawn via padded env PATH (intended helper actually spawns)
  const rigEnv = makeRig({}, { timeoutMs: 2500, envPath: "  " + STUB_X + "  " });
  // direct env-path broker (rigEnv only supplies cfg/count/pid files):
  // direct env-path broker:
  const envBroker = new StudioMcpBroker({ env: { PATH: process.env.PATH ?? "", MADBLOX_STUDIO_MCP_PATH: "  " + STUB_X + "  ", BX_CONFIG: rigEnv.cfgFile, BX_COUNT: rigEnv.countFile, BX_PID: rigEnv.pidFile, BX_STAMPFILE: rigEnv.stampFile }, requestTimeoutMs: 2500 });
  try {
    await envBroker.start();
    obs("BTC-11 env-path padded start state=" + envBroker.state + " helper=" + String(envBroker.helperPath()) + " pids=" + pidLines(rigEnv).join(","));
    for (const p of pidLines(rigEnv)) track(p);
    check(fails, envBroker.state === "ready", "11: padded PATH override did not spawn intended helper, state=" + envBroker.state + " codes=" + envBroker.diagnostics().map((d) => d.code).join(","));
  } finally { try { await within(envBroker.stop(), 6000, "11 env stop"); } catch {} sweepRig(rigEnv); await stopRig(rigEnv); }
  // quoted PATH override must fail coded with zero spawns
  const rigQ = makeRig({}, { timeoutMs: 2000 });
  const qBroker = new StudioMcpBroker({ env: { PATH: process.env.PATH ?? "", MADBLOX_STUDIO_MCP_PATH: '"' + STUB_X + '"', BX_CONFIG: rigQ.cfgFile, BX_COUNT: rigQ.countFile, BX_PID: rigQ.pidFile, BX_STAMPFILE: rigQ.stampFile }, requestTimeoutMs: 2000 });
  try {
    await qBroker.start();
    const qCodes = qBroker.diagnostics().map((d) => d.code);
    obs("BTC-11 quoted-path state=" + qBroker.state + " codes=" + qCodes.join(",") + " spawns=" + pidLines(rigQ).length);
    check(fails, qBroker.state === "failed" && (qCodes.includes("HELPER_MISSING") || qCodes.includes("HELPER_NOT_EXECUTABLE")), "11: quoted PATH did not fail with coded diagnostic");
    check(fails, pidLines(rigQ).length === 0, "11: quoted PATH spawned a fallback binary");
  } finally { await stopRig(rigQ); }
  // CLI CMD matrix
  const unbalanced = cliEnvFor({}, { MADBLOX_STUDIO_MCP_CMD: '"' + process.execPath + " " + STUB_JS });
  const rUnbal = await runCli(unbalanced.env, { timeoutMs: 15000 });
  obs("BTC-11 cli-unbalanced status=" + rUnbal.status + " err=" + rUnbal.err.slice(0, 200) + " spawns=" + cliPids(unbalanced.pidFile).length);
  check(fails, rUnbal.status === 2 && (rUnbal.out + rUnbal.err).includes("MADBLOX_STUDIO_MCP_CMD_PARSE_FAILED"), "11: unbalanced CMD status=" + rUnbal.status + " expected 2 + PARSE_FAILED");
  check(fails, cliPids(unbalanced.pidFile).length === 0, "11: unbalanced CMD spawned a helper");
  const wsCmd = cliEnvFor({}, { MADBLOX_STUDIO_MCP_CMD: "   ", MADBLOX_STUDIO_MCP_PATH: STUB_X });
  const rWs = await runCli(wsCmd.env, { timeoutMs: 15000 });
  obs("BTC-11 cli-ws-cmd+path status=" + rWs.status + " out=" + rWs.out.slice(0, 200).replace(/\n/g, "|"));
  check(fails, rWs.status === 0, "11: whitespace CMD + PATH override status=" + rWs.status + " expected intended spawn exit 0");
  const quoted = cliEnvFor({}, { MADBLOX_STUDIO_MCP_CMD: '"' + process.execPath + '" "' + STUB_JS + '"' });
  const rQuoted = await runCli(quoted.env, { timeoutMs: 15000 });
  obs("BTC-11 cli-quoted-cmd status=" + rQuoted.status + " spawns=" + cliPids(quoted.pidFile).length);
  check(fails, rQuoted.status === 0 && cliPids(quoted.pidFile).length === 1, "11: quoted-path CMD status=" + rQuoted.status + " spawns=" + cliPids(quoted.pidFile).length);
  finish(fails);
});

// ---------- BTC-12 TOCTOU swap ----------
test("BTC-12: helper swapped between probe and spawn", async () => {
  const fails: string[] = [];
  // deterministic variants first
  const dir = mkTmp("bx-toctou-");
  const nx = join(dir, "nonexec"); writeFileSync(nx, stubSource("N")); chmodSync(nx, 0o644);
  const detCases: Array<{ name: string; cmd: string }> = [
    { name: "b-nonexec", cmd: nx },
    { name: "c-deleted", cmd: join(dir, "gone") },
    { name: "d-directory", cmd: dir },
  ];
  for (const c of detCases) {
    const b = new StudioMcpBroker({ command: c.cmd, env: { PATH: process.env.PATH ?? "" }, requestTimeoutMs: 2000 });
    const t0 = Date.now();
    await within(b.start(), 5000, "12 " + c.name);
    obs("BTC-12 " + c.name + " state=" + b.state + " elapsed=" + (Date.now() - t0) + " codes=" + b.diagnostics().map((d) => d.code).join(","));
    check(fails, b.state === "failed", "12-" + c.name + ": state=" + b.state);
    check(fails, b.diagnostics().some((d) => d.severity === "error"), "12-" + c.name + ": no error diagnostic");
    await b.stop().catch(() => {});
  }
  // symlink target swap: link -> nonexec
  const link = join(dir, "linkhelper");
  symlinkSync(nx, link);
  const bLink = new StudioMcpBroker({ command: link, env: { PATH: process.env.PATH ?? "" }, requestTimeoutMs: 2000 });
  await bLink.start();
  obs("BTC-12 e-symlink-nonexec state=" + bLink.state + " codes=" + bLink.diagnostics().map((d) => d.code).join(","));
  check(fails, bLink.state === "failed", "12-e: symlink to nonexec spawned/ready, state=" + bLink.state);
  await bLink.stop().catch(() => {});
  // (a) racing swapper process, 20 samples: A probed file swapped for B before exec
  const raceDir = mkTmp("bx-race-");
  const helperPath = join(raceDir, "helperX");
  const srcA = join(raceDir, "srcA.js"); const srcB = join(raceDir, "srcB.js");
  writeFileSync(srcA, stubSource("AAA")); writeFileSync(srcB, stubSource("BBB"));
  chmodSync(srcA, 0o755); chmodSync(srcB, 0o755);
  writeFileSync(helperPath, stubSource("AAA")); chmodSync(helperPath, 0o755);
  const swapScript = join(raceDir, "swapper.js");
  writeFileSync(swapScript, [
    "const fs=require('node:fs');",
    "const P=process.argv[2],A=process.argv[3],B=process.argv[4],T=process.argv[5];",
    "const sab=new Int32Array(new SharedArrayBuffer(4));",
    "let flip=false;",
    "while(true){ flip=!flip; try{ fs.copyFileSync(flip?B:A,T); fs.renameSync(T,P); }catch{} Atomics.wait(sab,0,0,1); }",
  ].join("\n"));
  let silentB = 0; let changedDiag = 0; let readyA = 0; let failedOther = 0;
  for (let iter = 0; iter < 20; iter++) {
    writeFileSync(helperPath, stubSource("AAA")); chmodSync(helperPath, 0o755);
    const rig = makeRig({ stampNote: "race" + iter }, { timeoutMs: 2500 });
    const swapper = spawn(process.execPath, [swapScript, helperPath, srcA, srcB, join(raceDir, "tmp" + iter)], { env: { PATH: process.env.PATH ?? "" }, stdio: "ignore" });
    track(swapper.pid);
    const broker = new StudioMcpBroker({
      command: helperPath,
      env: { PATH: process.env.PATH ?? "", BX_CONFIG: rig.cfgFile, BX_COUNT: rig.countFile, BX_PID: rig.pidFile, BX_STAMPFILE: rig.stampFile },
      requestTimeoutMs: 2500,
    });
    try {
      await within(broker.start(), 6000, "12 race start " + iter);
      await sleep(120);
      let stamps = "";
      try { stamps = readFileSync(rig.stampFile, "utf8"); } catch {}
      const ranB = stamps.split("\n").includes("BBB");
      const ranA = stamps.split("\n").includes("AAA");
      const cd = broker.diagnostics().some((d) => d.code === "HELPER_CHANGED_DURING_PROBE");
      obs("BTC-12 race iter=" + iter + " state=" + broker.state + " ranA=" + ranA + " ranB=" + ranB + " changedDiag=" + cd + " codes=" + broker.diagnostics().map((d) => d.code).join(","));
      if (broker.state === "ready" && ranB) silentB++;
      else if (broker.state === "ready" && ranA) readyA++;
      else if (cd) changedDiag++;
      else failedOther++;
      check(fails, broker.state !== "starting", "12 race iter " + iter + " stuck starting");
    } finally {
      try { swapper.kill("SIGKILL"); } catch {}
      try { await within(broker.stop(), 7000, "12 race stop"); } catch {}
      sweepRig(rig);
    }
  }
  obs("BTC-12 race summary silentB=" + silentB + " readyA=" + readyA + " changedDuringProbe=" + changedDiag + " failedOther=" + failedOther + " of 20");
  check(fails, silentB === 0, "12a: swapped-in B executed silently " + silentB + "/20 runs (no HELPER_CHANGED_DURING_PROBE)");
  finish(fails);
});
// ---------- H8 fake-DOM renderer harness ----------
class FakeClassList { private s = new Set<string>(); add(n: string): void { this.s.add(n); } remove(n: string): void { this.s.delete(n); } contains(n: string): boolean { return this.s.has(n); } }
class FakeEl {
  tagName: string; children: FakeEl[] = []; className = ""; classList = new FakeClassList(); value = ""; selected = false; disabled = false; hidden = false;
  private text = ""; private listeners = new Map<string, Array<(...a: never[]) => unknown>>();
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v ?? ""); this.children = []; }
  appendChild(c: FakeEl): FakeEl { this.children.push(c); return c; }
  replaceChildren(...cs: FakeEl[]): void { this.children = cs; this.text = ""; }
  addEventListener(t: string, fn: (...a: never[]) => unknown): void { const l = this.listeners.get(t) ?? []; l.push(fn); this.listeners.set(t, l); }
  async dispatch(t: string): Promise<unknown> { let r: unknown; for (const fn of this.listeners.get(t) ?? []) r = await fn(); return r; }
}
const RENDERER_IDS = ["diagnostics", "bridge-status", "session-picker", "refresh-button", "selection-status", "tools", "explorer-tree", "explorer-refresh", "explorer-status", "attached-selection", "chat-prompt", "chat-send", "chat-status", "chat-log", "approval-mode", "approval-prompt", "approval-summary", "approval-approve", "approval-deny"];
async function settleDom(): Promise<void> { for (let i = 0; i < 5; i++) await sleep(0); }
interface FakeApi { refresh: () => Promise<unknown>; select: (id: string) => Promise<unknown>; setApprovalMode: (m: string) => Promise<unknown>; approvalDecision: (id: string, a: boolean) => Promise<unknown>; explorerTree: () => Promise<unknown>; chatSend: (p: unknown) => Promise<unknown>; onApprovalRequest: (fn: (r: unknown) => void) => void; }
function snap(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: "ready", helperPath: "/stub/StudioMCP", port: 43117, diagnostics: [], sessions: [{ studioId: "a", name: "Alpha" }, { studioId: "b", name: "Beta" }], selectedStudioId: null, approvalMode: "read_only", tools: [], toolsError: null, ...over };
}
async function makeRenderer(overrides: Partial<FakeApi> = {}, opts: { absent?: boolean; snapshot?: () => Promise<unknown> } = {}) {
  const els = new Map<string, FakeEl>(); for (const id of RENDERER_IDS) els.set(id, new FakeEl("div"));
  els.get("approval-prompt")!.hidden = true;
  let handler: ((r: unknown) => void) | null = null;
  const api: FakeApi = {
    refresh: opts.snapshot ?? (async () => snap()), select: async () => ({ ok: true, selectedStudioId: "b", diagnostics: [] }),
    setApprovalMode: async (m: string) => ({ ok: true, approvalMode: m }), approvalDecision: async () => ({ ok: true }),
    explorerTree: async () => ({ tree: null, diagnostics: [] }), chatSend: async () => ({ providerText: "", steps: [], diagnostics: [] }),
    onApprovalRequest: (fn) => { handler = fn; }, ...overrides,
  };
  if (!overrides.onApprovalRequest) api.onApprovalRequest = (fn) => { handler = fn; };
  const document = { getElementById: (id: string) => els.get(id) ?? null, createElement: (t: string) => new FakeEl(t), createTextNode: (t: string) => { const e = new FakeEl("#text"); e.textContent = t; return e; } };
  const window: Record<string, unknown> = opts.absent ? {} : { madbloxBroker: api };
  vm.runInNewContext(readFileSync(APP_JS, "utf8"), { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settleDom();
  return { els, api, fireApproval: (r: unknown) => handler?.(r) };
}
function findTag(el: FakeEl, tag: string, out: FakeEl[] = []): FakeEl[] { for (const c of el.children) { if (c.tagName === tag) out.push(c); findTag(c, tag, out); } return out; }
function allDomText(els: Map<string, FakeEl>): string { return [...els.values()].map((e) => e.textContent).join(" | "); }

// ---------- BTC-13 renderer malformed storm ----------
test("BTC-13: renderer malformed-entry storm", async () => {
  const fails: string[] = [];
  const xss = "<img src=x onerror=alert(1)>";
  const sessions: unknown[] = [];
  for (let i = 0; i < 5000; i++) sessions.push(null);
  sessions.push(
    42, "str", [1, 2], {}, { studioId: "" }, { studioId: "   " }, { studioId: 0 }, { studioId: 1e21 }, { studioId: Number.NaN },
    { studioId: "v1", name: "Valid One" }, { studioId: " v1 ", name: "Dup Trim" }, { studioId: "v1", name: "Dup Exact" },
    { studioId: "v2", name: { evil: true } }, { studioId: "v3", name: [1] }, { studioId: "v4", name: 7 }, { studioId: "v5" },
    { studioId: "v6", name: xss }, { studioId: "0", name: "Zero Dup" },
  );
  const tools: unknown[] = [];
  for (let i = 0; i < 5000; i++) tools.push(null);
  tools.push(
    {}, { name: 42 }, { name: "  " }, { name: "dup", description: "first" }, { name: " dup ", description: "second" },
    { name: "good1", description: { bad: true }, toolClass: { bad: true } }, { name: "good2", description: xss },
  );
  const diagnostics: unknown[] = [];
  for (let i = 0; i < 500; i++) diagnostics.push(null);
  diagnostics.push(7, { code: 42 }, { code: "X1", severity: "error" }, { code: "X2", message: { bad: 1 }, hint: { bad: 2 } }, { severity: "warn", message: "no code msg", hint: "h" });
  const storm = snap({ sessions, tools, diagnostics, selectedStudioId: "v1" });
  const t0 = Date.now();
  const { els } = await makeRenderer({}, { snapshot: async () => storm });
  const elapsed = Date.now() - t0;
  const picker = els.get("session-picker")!;
  const toolsEl = els.get("tools")!;
  const diagEl = els.get("diagnostics")!;
  const everything = allDomText(els);
  const pickerValues = picker.children.map((c) => c.value);
  obs("BTC-13 storm elapsed=" + elapsed + " pickerKids=" + picker.children.length + " values=" + JSON.stringify(pickerValues) + " toolsKids=" + toolsEl.children.length + " diagKids=" + diagEl.children.length);
  obs("BTC-13 toolsText=" + toolsEl.textContent.slice(0, 300));
  obs("BTC-13 diagText=" + diagEl.textContent.slice(0, 300));
  obs("BTC-13 selStatus=" + els.get("selection-status")!.textContent.slice(0, 200));
  check(fails, elapsed < 5000, "13: storm render exceeded harness time (" + elapsed + "ms)");
  check(fails, !everything.includes("[object Object]"), "13: [object Object] rendered in DOM");
  check(fails, !everything.includes("undefined"), "13: 'undefined' rendered in DOM");
  const uniq = new Set(pickerValues.filter((v) => v !== ""));
  check(fails, uniq.size === pickerValues.filter((v) => v !== "").length, "13: duplicate session options rendered: " + JSON.stringify(pickerValues));
  for (const want of ["v1", "v2", "v3", "v4", "v5", "v6"]) check(fails, uniq.has(want), "13: valid session " + want + " missing");
  check(fails, /Skipped \d+ malformed/.test(els.get("selection-status")!.textContent + diagEl.textContent), "13: skipped-malformed counts not surfaced");
  check(fails, findTag(picker, "IMG").length === 0 && findTag(toolsEl, "IMG").length === 0, "13: XSS payload created elements");
  check(fails, everything.includes(xss), "13: XSS payload not rendered as inert text");
  check(fails, toolsEl.children.length === 3, "13: expected 3 well-formed unique tools (dup, good1, good2), got " + toolsEl.children.length);
  // null snapshot then {} then non-array fields
  let mode = 0;
  const seq: unknown[] = [snap(), null, {}, snap({ sessions: "nope", tools: 42, diagnostics: { a: 1 } })];
  const r2 = await makeRenderer({}, { snapshot: async () => seq[Math.min(mode, seq.length - 1)] });
  mode = 1; await r2.els.get("refresh-button")!.dispatch("click"); await settleDom();
  const nullStatus = r2.els.get("bridge-status")!.textContent;
  obs("BTC-13 null-snapshot status=" + nullStatus + " pickerKids=" + r2.els.get("session-picker")!.children.length);
  check(fails, nullStatus.includes("Refresh failed"), "13: null snapshot did not surface Refresh failed (status=" + nullStatus + ")");
  check(fails, r2.els.get("refresh-button")!.disabled === false, "13: refresh button stuck disabled after null snapshot");
  mode = 2; await r2.els.get("refresh-button")!.dispatch("click"); await settleDom();
  obs("BTC-13 empty-obj status=" + r2.els.get("bridge-status")!.textContent + " pickerDisabled=" + r2.els.get("session-picker")!.disabled);
  check(fails, r2.els.get("session-picker")!.disabled === true, "13: {} snapshot picker not disabled");
  mode = 3; await r2.els.get("refresh-button")!.dispatch("click"); await settleDom();
  obs("BTC-13 nonarray status=" + r2.els.get("bridge-status")!.textContent);
  check(fails, r2.els.get("bridge-status")!.textContent.includes("ready"), "13: non-array-fields snapshot broke renderer");
  // clean 20-session snapshot selectable and sticking
  const many = Array.from({ length: 20 }, (_, i) => ({ studioId: "s" + i, name: "P" + i }));
  let lastSnap: Record<string, unknown> = snap({ sessions: many });
  const r3 = await makeRenderer({ select: async (id: string) => { lastSnap = snap({ sessions: many, selectedStudioId: id }); return { ok: true, selectedStudioId: id, diagnostics: [] }; }, refresh: async () => lastSnap }, { snapshot: async () => lastSnap });
  const picker3 = r3.els.get("session-picker")!;
  check(fails, picker3.children.length === 21, "13: 20-session picker kids=" + picker3.children.length + " expected 21");
  picker3.value = "s19"; await picker3.dispatch("change"); await settleDom();
  check(fails, r3.els.get("selection-status")!.textContent.includes("s19"), "13: 20th session selection did not stick: " + r3.els.get("selection-status")!.textContent);
  await r3.els.get("refresh-button")!.dispatch("click"); await settleDom();
  check(fails, picker3.children.some((c) => c.value === "s19" && c.selected), "13: s19 not selected after refresh");
  finish(fails);
});

// ---------- BTC-14 envelope confusion + selection identity ----------
test("BTC-14: session envelope confusion and selection identity", async () => {
  const fails: string[] = [];
  // (a) conflicting structured vs text duplicates - one deterministic winner, 5 repeats
  const winners = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const rig = makeRig({ sessionsRaw: { structuredContent: { studios: [{ id: "s1", name: "Struct" }] }, content: [{ type: "text", text: JSON.stringify([{ id: "s1", name: "Text" }]) }] } }, { timeoutMs: 2500 });
    try {
      await rig.broker.start();
      await rig.broker.refreshSessions();
      winners.add(rig.broker.registry.list()[0]?.name ?? "(none)");
    } finally { await stopRig(rig); }
  }
  obs("BTC-14a winners=" + [...winners].join(","));
  check(fails, winners.size === 1, "14a: winner not deterministic: " + [...winners].join(","));
  // (b) id/name normalization entries
  const rigB = makeRig({ sessionsRaw: { content: [{ type: "text", text: JSON.stringify([
    { studio_id: "", studioId: "fallback", name: "FB" },
    { studio_id: "  ", id: 7, name: "Seven" },
    { id: 0, name: "Zero" },
    { id: -0, name: "NegZero" },
    { id: 1e21, name: "Big" },
    { id: "n1", name: 123 },
  ]) }] } }, { timeoutMs: 2500 });
  try {
    await rigB.broker.start();
    await rigB.broker.refreshSessions();
    const got = rigB.broker.registry.list().map((s) => s.studioId + ":" + s.name).join(",");
    obs("BTC-14b got=" + got + " codes=" + codes(rigB).join(","));
    check(fails, rigB.broker.registry.get("fallback")?.name === "FB", "14b: empty primary id did not fall through to studioId");
    check(fails, rigB.broker.registry.get("7")?.name === "Seven", "14b: whitespace studio_id + numeric id 7 not normalized to \"7\"");
    check(fails, rigB.broker.registry.get("0") !== undefined, "14b: id 0 not normalized to \"0\"");
    check(fails, rigB.broker.registry.get("n1")?.name === "123", "14b: numeric name crash/misnormalization: " + String(rigB.broker.registry.get("n1")?.name));
    // all-malformed after good registry
    rigB.broker.selectSession("fallback");
    setCfg(rigB, { sessionsRaw: { content: [{ type: "text", text: JSON.stringify([{ studio_id: " " }, { nope: 1 }, null, 5]) }] } });
    let codeB = "";
    try { await rigB.broker.refreshSessions(); } catch (e) { codeB = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    obs("BTC-14b allmalformed code=" + codeB + " retained=" + rigB.broker.registry.list().length + " sel=" + String(rigB.broker.registry.selectedId()));
    check(fails, codeB === "SESSION_LIST_PARSE_FAILED", "14b: all-malformed code=" + codeB);
    check(fails, rigB.broker.registry.selectedId() === "fallback", "14b: selection not retained after all-malformed");
  } finally { await stopRig(rigB); }
  // (c) padded select across surfaces: HTTP + broker/IPC-equivalent + renderer
  const rigC = makeRig({}, { timeoutMs: 2500 });
  let httpC: BrokerHttpHandle | null = null;
  try {
    await rigC.broker.start();
    await rigC.broker.refreshSessions();
    httpC = await startBrokerHttpServer(rigC.broker, { port: 0 });
    const viaHttp = await httpJson(httpC.url + "/sessions/select", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: " s1 " }) });
    const viaBroker = rigC.broker.selectSession(" s1 ");
    obs("BTC-14c httpPadded=" + viaHttp.status + " brokerRawPadded=" + viaBroker + " selected=" + String(rigC.broker.registry.selectedId()));
    check(fails, viaHttp.status === 200, "14c: HTTP padded select=" + viaHttp.status);
    check(fails, viaBroker === true, "14c: padded select agrees HTTP(200/trim) vs IPC-raw broker select(" + viaBroker + ") - surfaces disagree");
    // (d) placeholder re-choice retains selection, no select call with ""
    let selectCalls14 = 0;
    const rr = await makeRenderer({ select: async () => { selectCalls14++; return { ok: false, diagnostics: [] }; } }, { snapshot: async () => snap({ sessions: [{ studioId: "s1", name: "A" }], selectedStudioId: "s1" }) });
    const pk = rr.els.get("session-picker")!;
    pk.value = ""; await pk.dispatch("change"); await settleDom();
    obs("BTC-14d placeholder selectCalls=" + selectCalls14);
    check(fails, selectCalls14 === 0, "14d: renderer issued select for placeholder value");
    check(fails, rigC.broker.selectSession("") === false && rigC.broker.registry.selectedId() === "s1", "14d: empty select changed selection");
    // (e) cross-surface identity after trimmed HTTP select
    const selRes = await httpJson(httpC.url + "/sessions");
    obs("BTC-14e httpSelected=" + String(selRes.body.selectedStudioId) + " brokerSelected=" + String(rigC.broker.registry.selectedId()));
    check(fails, selRes.body.selectedStudioId === rigC.broker.registry.selectedId() && selRes.body.selectedStudioId === "s1", "14e: cross-surface selectedStudioId mismatch");
  } finally { await httpC?.close().catch(() => {}); await stopRig(rigC); }
  finish(fails);
});
// ---------- BTC-15 approval races ----------
test("BTC-15: approval prompt races (gate + renderer legs)", async () => {
  const fails: string[] = [];
  // gate leg: approve arriving after gate timeout must never execute
  let prompts = 0;
  const lateGate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 800, approve: async () => { prompts++; await sleep(1100); return true; } });
  let executions = 0;
  const late = await lateGate.run("multi_edit", {}, async () => { executions++; return "ran"; });
  obs("BTC-15 gate-late-approve allowed=" + late.allowed + " code=" + (late.decision.diagnostic?.code ?? "null") + " executions=" + executions + " prompts=" + prompts);
  check(fails, late.allowed === false && executions === 0, "15-gate: post-timeout approve executed tool or was allowed");
  await sleep(500);
  check(fails, executions === 0, "15-gate: late approve executed tool after timeout settled");
  // gate leg: callback error denies, never executes
  const errGate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 800, approve: async () => { throw new Error("prompt boom"); } });
  const errRes = await errGate.run("multi_edit", {}, async () => { executions++; return "ran"; });
  check(fails, errRes.allowed === false && executions === 0, "15-gate: callback error allowed execution");
  // gate leg: concurrent decides serialize, exactly one prompt per call
  let promptCount = 0;
  const serGate = new ApprovalGate({ mode: "approve_edits", timeoutMs: 2000, approve: async () => { promptCount++; await sleep(60); return true; } });
  const [d1, d2] = await Promise.all([serGate.decide("multi_edit", {}), serGate.decide("multi_edit", {})]);
  obs("BTC-15 gate-serialize prompts=" + promptCount + " allowed=" + String(d1.allowed) + "/" + String(d2.allowed));
  check(fails, promptCount === 2 && d1.allowed && d2.allowed, "15-gate: concurrent decides did not serialize one prompt per call");
  // renderer (a): double-click approve while decision in flight - exactly one IPC decision expected
  const decisionsA: string[] = [];
  const ra = await makeRenderer({ approvalDecision: async (id: string) => { decisionsA.push(id); await sleep(250); return { ok: true }; } });
  ra.fireApproval({ id: "req-1", toolName: "multi_edit", toolClass: "write", summary: "first", timeoutMs: 30000 });
  await settleDom();
  const c1 = ra.els.get("approval-approve")!.dispatch("click");
  const c2 = ra.els.get("approval-approve")!.dispatch("click");
  await Promise.all([c1, c2]); await settleDom();
  obs("BTC-15 renderer-doubleclick decisions=" + JSON.stringify(decisionsA));
  check(fails, decisionsA.length === 1, "15a: double-click sent " + decisionsA.length + " approval decisions for one prompt");
  // renderer (e): stale ok:false landing while next prompt queued must end showing live prompt
  const rb = await makeRenderer({ approvalDecision: async () => { await sleep(200); return { ok: false, code: "APPROVAL_STALE_OR_UNKNOWN" }; } });
  rb.fireApproval({ id: "req-1", toolName: "multi_edit", toolClass: "write", summary: "FIRST-PROMPT", timeoutMs: 30000 });
  await settleDom();
  const decP = rb.els.get("approval-approve")!.dispatch("click");
  rb.fireApproval({ id: "req-2", toolName: "multi_edit", toolClass: "write", summary: "SECOND-PROMPT", timeoutMs: 30000 });
  await settleDom();
  await decP; await settleDom();
  const summaryNow = rb.els.get("approval-summary")!.textContent;
  const promptHidden = rb.els.get("approval-prompt")!.hidden;
  obs("BTC-15 renderer-stale summary=" + JSON.stringify(summaryNow) + " hidden=" + promptHidden + " status=" + rb.els.get("chat-status")!.textContent.slice(0, 160));
  check(fails, summaryNow.includes("SECOND-PROMPT") && promptHidden === false, "15e: renderer stranded on dead FIRST prompt after stale ok:false (summary=" + JSON.stringify(summaryNow.slice(0, 120)) + ")");
  // renderer (f-ish): decision click with no live prompt must not call API
  const decisionsF: string[] = [];
  const rf = await makeRenderer({ approvalDecision: async (id: string) => { decisionsF.push(id); return { ok: true }; } });
  await rf.els.get("approval-approve")!.dispatch("click"); await settleDom();
  obs("BTC-15 renderer-no-prompt decisions=" + JSON.stringify(decisionsF));
  check(fails, decisionsF.length === 0, "15f: decision sent with no live prompt");
  finish(fails);
});

// ---------- BTC-16 cache poisoning ----------
test("BTC-16: cache poisoning across generations", async () => {
  const fails: string[] = [];
  // (a) failed forced refresh (timeout) must not re-serve gen-1 as-is
  const rigA = makeRig({ gen: 1 }, { timeoutMs: 1500 });
  let httpA: BrokerHttpHandle | null = null;
  try {
    await rigA.broker.start();
    const g1 = await rigA.broker.listTools();
    check(fails, g1.some((t) => t.name === "gen1_tool"), "16a setup: gen1 not cached");
    setCfg(rigA, { delayTools: 6000 });
    let forcedErr = "";
    try { await rigA.broker.listTools(true); } catch (e) { forcedErr = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    const cAfterFail = countOf(rigA, "tools/list");
    obs("BTC-16a forcedTimeoutErr=" + forcedErr + " state=" + rigA.broker.state);
    setCfg(rigA, { delayTools: 0 });
    const unforced = await rigA.broker.listTools().catch((e: unknown) => "rejected:" + (e instanceof BrokerNotReadyError ? e.diagnostic.code : "?"));
    const delta = countOf(rigA, "tools/list") - cAfterFail;
    obs("BTC-16a unforced=" + (Array.isArray(unforced) ? unforced.map((t) => t.name).join(",") : unforced) + " newRoundTrips=" + delta);
    check(fails, delta === 1, "16a: unforced after failed forced refresh made " + delta + " round-trips (0 = stale gen-1 re-served as-is)");
    httpA = await startBrokerHttpServer(rigA.broker, { port: 0 });
    const viaHttp = await httpJson(httpA.url + "/tools");
    obs("BTC-16a GET/tools=" + viaHttp.status + " tools=" + JSON.stringify((viaHttp.body.tools as Array<{ name: string }>)?.map((t) => t.name)));
  } finally { await httpA?.close().catch(() => {}); await stopRig(rigA); }
  // (b) slow stale gen-1 forced refresh must not overwrite newer gen-2 cache
  const rigB = makeRig({ gen: 1, delayTools: 1200 }, { timeoutMs: 4000 });
  try {
    await rigB.broker.start();
    const slowP = rigB.broker.listTools(true);
    await sleep(250);
    setCfg(rigB, { gen: 2, delayTools: 0 });
    const fast = await rigB.broker.listTools(true);
    check(fails, fast.some((t) => t.name === "gen2_tool"), "16b setup: fast gen2 failed");
    const slow = await within(slowP, 6000, "16b slow settle");
    const cached = await rigB.broker.listTools();
    obs("BTC-16b slowReturned=" + slow.map((t) => t.name).join(",") + " cachedAfter=" + cached.map((t) => t.name).join(","));
    check(fails, cached.some((t) => t.name === "gen2_tool") && !cached.some((t) => t.name === "gen1_tool"), "16b: slow stale gen-1 overwrote gen-2 cache (last-finisher-wins)");
  } finally { await stopRig(rigB); }
  // (c) stop/start against gen-3: no pre-stop cache
  const rigC = makeRig({ gen: 1 }, { timeoutMs: 2500 });
  try {
    await rigC.broker.start();
    await rigC.broker.listTools();
    await rigC.broker.stop();
    setCfg(rigC, { gen: 3 });
    await rigC.broker.start();
    const cBefore = countOf(rigC, "tools/list");
    const t3 = await rigC.broker.listTools();
    obs("BTC-16c tools=" + t3.map((t) => t.name).join(",") + " roundTrips=" + (countOf(rigC, "tools/list") - cBefore));
    check(fails, t3.some((t) => t.name === "gen3_tool") && countOf(rigC, "tools/list") - cBefore === 1, "16c: pre-stop cache survived restart");
  } finally { await stopRig(rigC); }
  // (d) duplicate tool names: broker first-wins; renderer trim-dedupe agrees
  const rigD = makeRig({ tools: [{ name: "dup_tool", description: "first-wins", inputSchema: { type: "object", properties: {} } }, { name: "dup_tool", description: "second-loses", inputSchema: { type: "object", properties: {} } }] }, { timeoutMs: 2500 });
  try {
    await rigD.broker.start();
    const td = await rigD.broker.listTools(true);
    obs("BTC-16d brokerTools=" + td.map((t) => t.name + ":" + (t.description ?? "")).join(","));
    check(fails, td.length === 1 && td[0]?.description === "first-wins", "16d: broker duplicate handling is not first-wins");
  } finally { await stopRig(rigD); }
  const rr = await makeRenderer({}, { snapshot: async () => snap({ tools: [{ name: " foo ", description: "first-wins" }, { name: "foo", description: "second-loses" }] }) });
  const tEl = rr.els.get("tools")!;
  obs("BTC-16d rendererTools=" + tEl.textContent);
  check(fails, tEl.children.length === 1 && tEl.textContent.includes("first-wins") && !tEl.textContent.includes("second-loses"), "16d: renderer trim-dedupe disagree (kids=" + tEl.children.length + ")");
  finish(fails);
});

// ---------- BTC-17 CLI exit matrix ----------
test("BTC-17: CLI exit-code matrix", async () => {
  const fails: string[] = [];
  const expectRow = async (label: string, env: Record<string, string>, wantStatus: number, opts: { timeoutMs?: number; signal?: string; signalAtMs?: number; mustInclude?: string; pidFile?: string; maxElapsed?: number } = {}): Promise<CliResult> => {
    const r = await runCli(env, { timeoutMs: opts.timeoutMs ?? 20000, signal: opts.signal, signalAtMs: opts.signalAtMs });
    obs("BTC-17 " + label + " status=" + String(r.status) + " signal=" + String(r.signal) + " elapsed=" + r.elapsed + " timedOut=" + r.timedOut + " out=" + r.out.slice(0, 240).replace(/\n/g, "|") + " err=" + r.err.slice(0, 200).replace(/\n/g, "|"));
    check(fails, r.status === wantStatus, "17-" + label + ": exit=" + String(r.status) + " expected " + wantStatus + " combined=" + (r.out + r.err).slice(0, 300));
    if (opts.mustInclude) check(fails, (r.out + r.err).includes(opts.mustInclude), "17-" + label + ": output missing " + opts.mustInclude);
    if (opts.maxElapsed) check(fails, r.elapsed <= opts.maxElapsed, "17-" + label + ": elapsed=" + r.elapsed + " exceeded " + opts.maxElapsed);
    if (opts.pidFile) { const ps = cliPids(opts.pidFile); for (const p of ps) track(p); }
    return r;
  };
  { const c = cliEnvFor({}); await expectRow("1-success", c.env, 0, { mustInclude: "gen1_tool", pidFile: c.pidFile }); }
  { const c = cliEnvFor({ sessions: [] }); const r = await expectRow("2-zero-sessions", c.env, 0, { pidFile: c.pidFile }); obs("BTC-17 row2 actual=" + String(r.status) + " (F13 accept-as-designed: genuine-empty exit 0 = PASS)"); }
  { const c = cliEnvFor({ tools: [] }); await expectRow("3-empty-tools", c.env, 0, { pidFile: c.pidFile }); }
  { const c = cliEnvFor({}, { MADBLOX_STUDIO_MCP_CMD: "", MADBLOX_STUDIO_MCP_PATH: "/nonexistent/helper-bx" }); await expectRow("4-missing", c.env, 2, { mustInclude: "HELPER_MISSING", maxElapsed: 5000 }); }
  { const c = cliEnvFor({ exitOnInit: true }); await expectRow("5-helper-exits", c.env, 2, { maxElapsed: 6000, pidFile: c.pidFile }); }
  { const c = cliEnvFor({ sessionsRaw: { content: [{ type: "text", text: '[{"studio_id":"x"' }] } }); await expectRow("6-sessions-parsefail-tools-ok", c.env, 2, { mustInclude: "gen1_tool", pidFile: c.pidFile }); }
  { const c = cliEnvFor({ toolsError: "tools boom BX" }); await expectRow("7-tools-throws", c.env, 2, { pidFile: c.pidFile }); }
  { const c = cliEnvFor({}, { MADBLOX_STUDIO_MCP_CMD: '"' + process.execPath + " " + STUB_JS }); const r = await expectRow("8-cmd-unbalanced", c.env, 2, { mustInclude: "MADBLOX_STUDIO_MCP_CMD_PARSE_FAILED" }); obs("BTC-17 row8 helperSpawns=" + cliPids(c.pidFile).length); check(fails, cliPids(c.pidFile).length === 0, "17-8: unbalanced CMD spawned helper(s)"); }
  { const c = cliEnvFor({}, { MADBLOX_BROKER_TIMEOUT_MS: "0" }); const r = await expectRow("9-invalid-timeout-success", c.env, 0, { pidFile: c.pidFile }); check(fails, r.err.includes("BROKER_TIMEOUT_INVALID"), "17-9: BROKER_TIMEOUT_INVALID not on stderr: err=" + r.err.slice(0, 200)); }
  // row 10: SIGINT mid-start
  {
    const c = cliEnvFor({ delayInit: 8000 }, { MADBLOX_BROKER_TIMEOUT_MS: "20000" });
    const r = await runCli(c.env, { timeoutMs: 15000, signal: "SIGINT", signalAtMs: 1200 });
    const helpers = cliPids(c.pidFile); for (const p of helpers) track(p);
    await sleep(400);
    const aliveHelpers = helpers.filter(pidAlive);
    obs("BTC-17 row10 sigint status=" + String(r.status) + " signal=" + String(r.signal) + " elapsed=" + r.elapsed + " helpers=" + helpers.join(",") + " aliveHelpers=" + aliveHelpers.join(","));
    check(fails, r.signal === "SIGINT" || !r.timedOut, "17-10: CLI did not die by SIGINT (status=" + String(r.status) + " timedOut=" + r.timedOut + ")");
    check(fails, aliveHelpers.length === 0, "17-10: helper orphaned after CLI SIGINT: " + aliveHelpers.join(","));
    for (const p of helpers) killPid(p);
  }
  // row 11: wedged helper on shutdown path, bounded exit
  {
    const c = cliEnvFor({ ignoreSigterm: true, ignoreClose: true }, { MADBLOX_BROKER_TIMEOUT_MS: "2000" });
    const r = await runCli(c.env, { timeoutMs: 16000 });
    const helpers = cliPids(c.pidFile); for (const p of helpers) track(p);
    obs("BTC-17 row11 wedged status=" + String(r.status) + " elapsed=" + r.elapsed + " timedOut=" + r.timedOut + " helpersAliveBeforeSweep=" + helpers.filter(pidAlive).join(","));
    check(fails, !r.timedOut && r.status !== null, "17-11: wedged shutdown hung past harness bound (elapsed=" + r.elapsed + ")");
    check(fails, r.elapsed <= 9000, "17-11: wedged shutdown unbounded elapsed=" + r.elapsed + " expected <=~2x2000ms+slack");
    for (const p of helpers) killPid(p);
  }
  finish(fails);
});

// ---------- BTC-18 recovery generations ----------
test("BTC-18: refresh recovery generations and stale-selection lifecycle", async () => {
  const fails: string[] = [];
  // (a) failed broker: repeated refresh attempts - no respawn, no diagnostic stacking
  const dirA = mkTmp("bx-18-");
  const envObj: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", MADBLOX_STUDIO_MCP_PATH: "/nonexistent/helper-bx18", BX_CONFIG: join(dirA, "cfg.json"), BX_COUNT: join(dirA, "counts.txt"), BX_PID: join(dirA, "pids.txt"), BX_STAMPFILE: join(dirA, "stamps.txt") };
  writeFileSync(envObj.BX_CONFIG as string, JSON.stringify({ gen: 1, sessions: [{ studio_id: "s1", name: "A" }, { studio_id: "s2", name: "B" }] }));
  writeFileSync(envObj.BX_PID as string, "");
  const broker = new StudioMcpBroker({ env: envObj, requestTimeoutMs: 2000 });
  try {
    await broker.start();
    check(fails, broker.state === "failed", "18a setup state=" + broker.state);
    for (let i = 0; i < 3; i++) { try { await broker.refreshAll(); } catch {} }
    const pidCount18 = readFileSync(envObj.BX_PID as string, "utf8").split("\n").filter(Boolean).length;
    const errCount = broker.diagnostics().filter((d) => d.code === "HELPER_MISSING").length;
    obs("BTC-18a spawns=" + pidCount18 + " HELPER_MISSINGx" + errCount + " codes=" + broker.diagnostics().map((d) => d.code).join(","));
    check(fails, pidCount18 === 0, "18a: refresh on failed broker respawned helper");
    check(fails, errCount === 1, "18a: HELPER_MISSING stacked " + errCount + "x across 3 refreshes");
    // (b) remedy env in place, same broker start() becomes ready
    envObj.MADBLOX_STUDIO_MCP_PATH = STUB_X;
    await within(broker.start(), 6000, "18b remedy start");
    for (const line of readFileSync(envObj.BX_PID as string, "utf8").split("\n")) { const p = Number(line.trim()); if (p > 0) track(p); }
    obs("BTC-18b state=" + broker.state + " codes=" + broker.diagnostics().map((d) => d.code).join(","));
    check(fails, broker.state === "ready", "18b: remedied broker did not become ready in-process");
    await broker.refreshSessions();
    await broker.listTools();
    check(fails, broker.registry.list().length === 2, "18b: sessions/tools did not populate after remedy");
    // (c) genuinely empty list clears selection
    broker.selectSession("s1");
    writeFileSync(envObj.BX_CONFIG as string, JSON.stringify({ gen: 1, sessionsRaw: { content: [{ type: "text", text: "[]" }] } }));
    await broker.refreshSessions();
    obs("BTC-18c sel=" + String(broker.registry.selectedId()) + " codes=" + broker.diagnostics().map((d) => d.code).join(","));
    check(fails, broker.registry.selectedId() === null && broker.registry.list().length === 0, "18c: genuine empty did not clear selection");
    check(fails, broker.diagnostics().some((d) => d.code === "NO_SESSIONS"), "18c: NO_SESSIONS diagnostic missing on genuine empty");
    // (d) all-malformed retains A + does not claim NO_SESSIONS
    writeFileSync(envObj.BX_CONFIG as string, JSON.stringify({ gen: 1, sessions: [{ studio_id: "s1", name: "A" }, { studio_id: "s2", name: "B" }] }));
    await broker.refreshSessions();
    broker.selectSession("s1");
    writeFileSync(envObj.BX_CONFIG as string, JSON.stringify({ gen: 1, sessionsRaw: { content: [{ type: "text", text: JSON.stringify([{ studio_id: " " }, { nope: true }]) }] } }));
    let codeD = "";
    try { await broker.refreshSessions(); } catch (e) { codeD = e instanceof BrokerNotReadyError ? e.diagnostic.code : "OTHER"; }
    const codesD = broker.diagnostics().map((d) => d.code);
    obs("BTC-18d code=" + codeD + " sel=" + String(broker.registry.selectedId()) + " codes=" + codesD.join(","));
    check(fails, codeD === "SESSION_LIST_PARSE_FAILED" && broker.registry.selectedId() === "s1", "18d: all-malformed did not retain selection (code=" + codeD + ")");
    check(fails, codesD.includes("SESSION_LIST_PARSE_FAILED") && !codesD.includes("NO_SESSIONS"), "18d: panel claims NO_SESSIONS over retained registry or hides parse failure");
    // (e) B only: selection cleared, B not auto-selected
    writeFileSync(envObj.BX_CONFIG as string, JSON.stringify({ gen: 1, sessions: [{ studio_id: "s2", name: "B" }] }));
    await broker.refreshSessions();
    obs("BTC-18e sel=" + String(broker.registry.selectedId()) + " registry=" + broker.registry.list().map((s) => s.studioId).join(","));
    check(fails, broker.registry.selectedId() === null && broker.registry.list().length === 1, "18e: vanished-id selection not cleared / B auto-selected");
  } finally {
    try { await within(broker.stop(), 6000, "18 stop"); } catch {}
    try { for (const line of readFileSync(envObj.BX_PID as string, "utf8").split("\n")) { const p = Number(line.trim()); if (p > 0) killPid(p); } } catch {}
  }
  // renderer leg of (a): failed snapshot refresh x3 - no DOM diagnostic stacking, button re-enables
  const failSnap = snap({ state: "failed", sessions: [], selectedStudioId: null, diagnostics: [{ code: "HELPER_MISSING", severity: "error", message: "missing", hint: "fix" }], tools: [], toolsError: "HELPER_MISSING: missing" });
  const rr = await makeRenderer({}, { snapshot: async () => failSnap });
  for (let i = 0; i < 3; i++) { await rr.els.get("refresh-button")!.dispatch("click"); await settleDom(); }
  const diagKids = rr.els.get("diagnostics")!.children.length;
  obs("BTC-18a-renderer diagKidsAfter3=" + diagKids + " btnDisabled=" + rr.els.get("refresh-button")!.disabled + " pickerDisabled=" + rr.els.get("session-picker")!.disabled);
  check(fails, diagKids === 1, "18a-renderer: diagnostics stacked to " + diagKids + " after 3 failed refreshes");
  check(fails, rr.els.get("refresh-button")!.disabled === false, "18a-renderer: refresh button stuck disabled");
  finish(fails);
});
