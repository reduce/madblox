import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request as httpReq } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { BrokerNotReadyError, StudioMcpBroker, DEFAULT_TIMEOUT_MS, parseBrokerTimeoutMs } from "../src/broker";
import { startBrokerHttpServer, type BrokerHttpHandle } from "../src/httpServer";
import { parseStudioList } from "../src/sessions";
import { probeHost } from "../src/diagnostics";

/**
 * WAVE 1 TEET (phase 10): executes .wave/teet-tc.md TC-1..35 headlessly.
 * Stub-MCP HTTP bridge, CLI child, fake-DOM renderer. TC-36..39 are
 * LIVE-UNVERIFIED / GUI-UNVERIFIED (skipped here, recorded in .wave/teet.md).
 * EXPECTED-FAIL TCs (13,14,15a,19,20,31b,32) assert the KNOWN deferred
 * behaviour; if the criterion suddenly passes, the test fails => UNEXPECTED-PASS finding.
 * All brokers/servers/tmpdirs are stopped/removed in finally; leftovers checked.
 */
const APP_JS = join(__dirname, "../../renderer/app.js");
const CLI_JS = join(__dirname, "../src/cli.js");
const MAIN_TS = join(__dirname, "../../src/main.ts");

const STUB = String.raw`
const { createInterface } = require("node:readline");
const fs = require("node:fs");
const mode = process.env.TEET_MODE || "ok";
const countFile = process.env.TEET_COUNT_FILE || "";
const sessFile = process.env.TEET_SESSIONS_FILE || "";
if (process.env.TEET_PID_FILE) { try { fs.appendFileSync(process.env.TEET_PID_FILE, String(process.pid)+"\n"); } catch {} }
if (mode === "wedged") process.on("SIGTERM", () => {});
if (mode === "exit") process.exit(3);
if (mode === "garbage") { process.stdout.write("not json at all\n"); setInterval(() => {}, 1000); }
function count(m) { if (countFile) { try { fs.appendFileSync(countFile, m + "\n"); } catch {} } }
function sessions() {
  try { if (sessFile && fs.existsSync(sessFile)) return JSON.parse(fs.readFileSync(sessFile, "utf8")); } catch { return []; }
  try { return process.env.TEET_SESSIONS_JSON ? JSON.parse(process.env.TEET_SESSIONS_JSON) : [{studio_id:"w1-a",name:"A"},{studio_id:"w1-b",name:"B"}]; } catch { return []; }
}
function send(o){process.stdout.write(JSON.stringify(o)+"\n");}
function result(id,r){send({jsonrpc:"2.0",id,result:r});}
function fail(id,msg){send({jsonrpc:"2.0",id,error:{code:-32603,message:msg}});}
let sessCalls=0, toolCalls=0, initCalls=0;
const T1=[{name:"list_roblox_studios",description:"list",inputSchema:{type:"object",properties:{}}},{name:"multi_edit",description:"edit",inputSchema:{type:"object",properties:{}}}];
const rl= mode==="garbage" ? { on: () => {} } : createInterface({input:process.stdin,terminal:false});
rl.on("line",(line)=>{
  let req; try{req=JSON.parse(line);}catch{return;}
  const id=req.id??null; const method=req.method||"";
  if(String(method).startsWith("notifications/")) return;
  count(method);
  const reply=(fn,delay)=>{ if(delay) setTimeout(fn,delay); else fn(); };
  if(method==="initialize"){ initCalls++; reply(()=>result(id,{protocolVersion:"2024-11-05",capabilities:{},serverInfo:{name:"teet-stub",version:"0.0.1"}}), mode==="delay-handshake"?1500:0); return; }
  if(method==="ping") return result(id,{});
  if(method==="tools/list"){
    toolCalls++;
    const cursor=req.params&&req.params.cursor;
    if(mode==="tools-timeout"&&toolCalls===1) return reply(()=>result(id,{tools:T1}),3500);
    if(mode==="tools-timeout-long") return reply(()=>result(id,{tools:T1}),6000);
    if(mode==="wedged") return reply(()=>result(id,{tools:T1}),8000);
    if(mode==="tools-error"||mode==="both-error") return fail(id,"tools boom TEET");
    if(mode==="tools-error-second"&&toolCalls>1) return fail(id,"tools boom second TEET");
    if(mode==="empty-tools") return result(id,{tools:[]});
    if(mode==="paginated"){ if(cursor) return result(id,{tools:[{name:"page2_tool",description:"p2",inputSchema:{type:"object",properties:{}}}]}); return result(id,{tools:[...T1,{name:"page1_tool",description:"p1",inputSchema:{type:"object",properties:{}}}],nextCursor:"c2"}); }
    if(mode==="dup-tools") return result(id,{tools:[...T1,T1[0]]});
    return result(id,{tools:T1});
  }
  if(method==="tools/call"){
    const name=req.params&&req.params.name;
    if(name==="list_roblox_studios"){
      sessCalls++;
      const cursor=req.params&&req.params.arguments&&req.params.arguments.cursor;
      if(mode==="sessions-error"||mode==="both-error") return fail(id,"sessions boom TEET");
      if(mode==="sessions-error-second"&&sessCalls>1) return fail(id,"sessions boom second TEET");
      const payload=()=>{ const s=sessions(); if(mode==="paginated"&&!cursor){ return {content:[{type:"text",text:JSON.stringify(s.slice(0,1))}],nextCursor:"c2"}; } if(mode==="paginated"&&cursor){ return {content:[{type:"text",text:JSON.stringify([s[0],...s.slice(1)])}]}; } return {content:[{type:"text",text:JSON.stringify(s)}]}; };
      if(mode==="delay-sessions-second"&&sessCalls>1) return reply(()=>result(id,payload()),2000);
      if(mode==="sessions-timeout") return reply(()=>result(id,payload()),4000);
      result(id,payload());
      if(mode==="die-after-sessions") setTimeout(()=>process.exit(3),60);
      return;
    }
    return result(id,{content:[{type:"text",text:"{}"}]});
  }
  return fail(id,"unknown method TEET");
});
`;
const tmpRoots: string[] = [];
function mkTmp(): string { const d = mkdtempSync(join(tmpdir(), "teet-")); tmpRoots.push(d); return d; }
const stubCache: { path: string } = (() => { const d = mkTmp(); const p = join(d, "teet-stub.js"); writeFileSync(p, STUB); return { path: p }; })();

interface Rig { broker: StudioMcpBroker; dir: string; countFile: string; sessionsFile: string; pidFile: string }
// (countOf below reads the stub count file directly)
function countOf(r: Rig, m: string): number { try { return readFileSync(r.countFile, "utf8").split("\n").filter((l) => l === m).length; } catch { return 0; } }
function makeBroker(mode = "ok", opts: { sessions?: unknown; timeoutMs?: number; extraEnv?: Record<string, string>; sessionsFile?: boolean } = {}): Rig {
  const dir = mkTmp();
  const sessionsFile = join(dir, "sessions.json");
  if (opts.sessions !== undefined || opts.sessionsFile) writeFileSync(sessionsFile, JSON.stringify(opts.sessions ?? [{ studio_id: "w1-a", name: "A" }, { studio_id: "w1-b", name: "B" }]));
  const rig: Rig = { dir, countFile: join(dir, "counts.txt"), sessionsFile, pidFile: join(dir, "pid.txt"), broker: null as unknown as StudioMcpBroker };
  writeFileSync(rig.countFile, "");
  rig.broker = new StudioMcpBroker({
    command: process.execPath, args: [stubCache.path],
    env: { ...process.env, TEET_MODE: mode, TEET_COUNT_FILE: rig.countFile, TEET_PID_FILE: rig.pidFile, TEET_SESSIONS_FILE: sessionsFile, ...(opts.extraEnv ?? {}) },
    requestTimeoutMs: opts.timeoutMs ?? 3000,
  });
  return rig;
}
async function stopBroker(r: Rig): Promise<void> { try { await r.broker.stop(); } catch {} }
function killStubPids(r: Rig): void { try { for (const line of readFileSync(r.pidFile, "utf8").split("\n")) { const pid = Number(line.trim()); if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch {} } } } catch {} }
// Real-timer exception: behaviour under test is subprocess/timeout wall-clock (TC-2/12/15/16/32); fake timers cannot drive a spawned stub.
async function withinMs<T>(p: Promise<T>, ms: number): Promise<T> { return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("bound exceeded")), ms))]); }
function sleep(ms: number): Promise<void> { return new Promise<void>((resolve) => setTimeout(resolve, ms)); }
function codes(b: StudioMcpBroker): string[] { return b.diagnostics().map((d) => d.code); }
type JsonBody = Record<string, unknown>;
async function httpJson(url: string, init?: RequestInit): Promise<{ status: number; body: JsonBody }> {
  const res = await fetch(url, init); let body: JsonBody = {}; try { body = (await res.json()) as JsonBody; } catch {}
  return { status: res.status, body };
}
function obs(msg: string): void { console.log(`TEET-OBS ${msg}`); }

// cleanup bookkeeping
test.after(async () => {
  for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
  const left = tmpRoots.filter((d) => existsSync(d));
  obs(`leftover-tmpdirs=${left.length}`);
  assert.equal(left.length, 0, "tmpdir leftovers");
});

// ---------- TC-1 / TC-8 / TC-6 ----------
test("TC-1: single start spawns once, ready, loopback actual port", async () => {
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start(); assert.equal(rig.broker.state, "ready");
    await rig.broker.start();
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    assert.equal(http.host, "127.0.0.1"); assert.ok(http.port > 0);
    obs(`TC-1 initialize=${countOf(rig, "initialize")} port=${http.port}`);
    assert.equal(countOf(rig, "initialize"), 1);
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-8: tools cache round-trips 1, +0, +1", async () => {
  const rig = makeBroker("ok");
  try {
    await rig.broker.start();
    const t1 = await rig.broker.listTools(); assert.ok(t1.some((t) => t.name === "list_roblox_studios"));
    const c1 = countOf(rig, "tools/list");
    await rig.broker.listTools(); assert.equal(countOf(rig, "tools/list"), c1);
    await rig.broker.listTools(true); assert.equal(countOf(rig, "tools/list"), c1 + 1);
  } finally { await stopBroker(rig); }
});
test("TC-6: session counts 0/1/many/20", async () => {
  for (const [n, label] of [[0, "zero"], [1, "one"], [2, "many"], [20, "twenty"]] as const) {
    const sessions = Array.from({ length: n }, (_, i) => ({ studio_id: `s${i}`, name: `P${i}` }));
    const rig = makeBroker("ok", { sessions });
    try {
      await rig.broker.start(); await rig.broker.refreshSessions();
      const c = codes(rig.broker);
      if (n === 0) { assert.ok(c.includes("NO_SESSIONS")); assert.equal(rig.broker.registry.selectedId(), null); }
      if (n === 1) { assert.ok(c.includes("OK")); assert.equal(rig.broker.registry.list()[0].studioId, "s0"); }
      if (n >= 2) { assert.ok(c.includes("MULTIPLE_SESSIONS")); }
      if (n === 20) { assert.equal(rig.broker.registry.list().length, 20); assert.equal(rig.broker.selectSession("s19"), true); assert.equal(rig.broker.registry.selectedId(), "s19"); }
    } finally { await stopBroker(rig); }
  }
});

// ---------- TC-2,3,4,5 ----------
test("TC-2: exit-immediately helper start settles failed HELPER_NOT_RESPONDING, listTools rejects", async () => {
  const rig = makeBroker("exit", { timeoutMs: 3000 });
  try {
    const t0 = Date.now(); await withinMs(rig.broker.start(), 5000); assert.ok(Date.now() - t0 <= 5000);
    assert.equal(rig.broker.state, "failed");
    obs(`TC-2 codes=${codes(rig.broker).join(",")}`);
    assert.ok(codes(rig.broker).includes("HELPER_NOT_RESPONDING"));
    await assert.rejects(rig.broker.listTools(), BrokerNotReadyError);
  } finally { await stopBroker(rig); }
});
test("TC-3: STUDIO_MISSING probe + HELPER_MISSING explicit bad path", async () => {
  const probe = probeHost({ ...process.env, HOME: "/nonexistent-home-teet" } as NodeJS.ProcessEnv);
  obs(`TC-3 probe platform=${probe.platform} helper=${String(probe.helperPath)}`);
  const bad = new StudioMcpBroker({ command: "/nonexistent/helper", env: { ...process.env, MADBLOX_STUDIO_MCP_PATH: "/nonexistent/helper" }, requestTimeoutMs: 2000 });
  await bad.start();
  const diags = bad.diagnostics();
  obs(`TC-3 badpath codes=${diags.map((d) => d.code).join(",")} msg=${diags[0]?.message ?? ""}`);
  assert.equal(bad.state, "failed");
  assert.ok(diags.some((d) => d.code === "HELPER_MISSING" && d.message.includes("/nonexistent/helper")));
});
test("TC-4: helper boundaries nonexec/dir/precedence", async () => {
  const dir = mkTmp(); const nonexec = join(dir, "nonexec"); writeFileSync(nonexec, "x"); chmodSync(nonexec, 0o644);
  for (const cmd of [nonexec, dir]) {
    const b = new StudioMcpBroker({ command: cmd, env: { ...process.env }, requestTimeoutMs: 1500 });
    await b.start(); obs(`TC-4 cmd=${cmd} codes=${codes(b).join(",")}`);
    assert.ok(codes(b).includes("HELPER_MISSING"), `${cmd} -> ${codes(b)}`);
  }
  const rig = makeBroker("ok", { extraEnv: { MADBLOX_STUDIO_MCP_PATH: "/nonexistent/bad" } });
  try { await rig.broker.start(); assert.equal(rig.broker.state, "ready"); obs(`TC-4 precedence ready helper=${rig.broker.helperPath()}`); } finally { await stopBroker(rig); }
  assert.equal(parseBrokerTimeoutMs("  ").diagnostic, null);
});
test("TC-5: garbage/tools-error/sessions-error codes, registry retained", async () => {
  const g = makeBroker("garbage", { timeoutMs: 2000 });
  try { await g.broker.start(); obs(`TC-5 garbage codes=${codes(g.broker).join(",")}`); assert.equal(g.broker.state, "failed"); assert.ok(codes(g.broker).some((c) => c === "HELPER_NOT_RESPONDING" || c === "HELPER_STALE_OR_INCOMPATIBLE")); } finally { await stopBroker(g); }
  const t = makeBroker("tools-error");
  try { await t.broker.start(); await t.broker.refreshSessions(); await assert.rejects(t.broker.listTools(true)); obs(`TC-5 tools-error codes=${codes(t.broker).join(",")}`); assert.ok(codes(t.broker).includes("HELPER_STALE_OR_INCOMPATIBLE")); assert.equal(t.broker.registry.list().length, 2); } finally { await stopBroker(t); }
  const s = makeBroker("sessions-error");
  try { await s.broker.start(); await assert.rejects(s.broker.refreshSessions()); obs(`TC-5 sessions-error codes=${codes(s.broker).join(",")}`); assert.ok(codes(s.broker).includes("HELPER_STALE_OR_INCOMPATIBLE")); } finally { await stopBroker(s); }
});
test("TC-7: session parsing envelopes + malformed", () => {
  const envs: unknown[] = [
    { structuredContent: { studios: [{ studio_id: "x1", place_name: "PX" }] } },
    { structuredContent: { sessions: [{ studioId: "x2", gameName: "G2" }] } },
    { structuredContent: { results: [{ id: "x3", title: "T3" }] } },
    { content: [{ type: "text", text: JSON.stringify([{ studio_id: "x4", name: "N4" }]) }] },
    [{ studio_id: "x5", placeName: "PN5" }],
  ];
  for (const e of envs) assert.equal(parseStudioList(e).length, 1, JSON.stringify(e));
  const malformed = parseStudioList([{ studio_id: " ok ", name: "  " }, { studio_id: "" }, { studio_id: "   " }, { studio_id: true }, { studio_id: null }, { studio_id: { x: 1 } }, { studio_id: Number.POSITIVE_INFINITY }, "str", null, 42, { id: "second", name: null }, { studio_id: "ok", name: "dup" }]);
  obs(`TC-7 malformed=${JSON.stringify(malformed.map((s) => [s.studioId, s.name]))}`);
  assert.deepEqual(malformed.map((s) => s.studioId), ["ok", "second"]);
  assert.equal(malformed[0].name, "ok");
});
test("TC-21: id/name normalization + duplicate tools", async () => {
  const sessions: unknown[] = [" abc ", "abc", 42, "42", "ABC", { studio_id: "  " }, "0", "-1", "1.5"].map((v) => typeof v === "object" ? v : { studio_id: v, name: "  " });
  sessions.push({ studio_id: "wsname", name: "   " });
  const rig = makeBroker("ok", { sessions });
  let brokerThrew = "";
  try {
    await rig.broker.start();
    let list: Array<{ studioId: string; name: string }> = [];
    try { list = await rig.broker.refreshSessions(); } catch (e) { brokerThrew = String(e); }
    if (brokerThrew) list = parseStudioList({ content: [{ type: "text", text: JSON.stringify(sessions) }] });
    obs(`TC-21 brokerThrew=${brokerThrew.slice(0, 160)} sessions=${JSON.stringify(list.map((s) => [s.studioId, s.name]))}`);
    const ids = list.map((s) => s.studioId);
    assert.ok(ids.includes("abc") && ids.includes("42") && ids.includes("ABC") && ids.includes("0") && ids.includes("-1") && ids.includes("1.5"));
    assert.equal(ids.filter((i) => i === "abc").length, 1); assert.equal(ids.filter((i) => i === "42").length, 1);
    assert.equal(list.find((s) => s.studioId === "wsname")?.name, "wsname");
  } finally { await stopBroker(rig); }
  const dup = makeBroker("dup-tools");
  let dupCount = -1;
  try { await dup.broker.start(); const tools = await dup.broker.listTools(true); dupCount = tools.filter((t) => t.name === "list_roblox_studios").length; obs(`TC-21 dup-tools count=${tools.length} dupNameCount=${dupCount} names=${tools.map((t) => t.name).join(",")}`); } finally { await stopBroker(dup); }
  assert.ok(!brokerThrew && dupCount === 1, `TC-21 criterion: brokerThrew=${brokerThrew.slice(0, 120)} dupNameCount=${dupCount}`);
});
test("TC-9: ready HTTP bridge tools/sessions/select/diagnostics, loopback+occupied refusal", async () => {
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start(); await rig.broker.refreshSessions();
    await assert.rejects(startBrokerHttpServer(rig.broker, { host: "0.0.0.0", port: 0 }), /loopback-only/);
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    assert.equal(http.host, "127.0.0.1"); assert.ok(http.port > 0);
    const tools = await httpJson(`${http.url}/tools`); assert.equal(tools.status, 200); assert.ok(Array.isArray(tools.body.tools));
    const sess = await httpJson(`${http.url}/sessions`); assert.equal(sess.status, 200); assert.equal((sess.body.sessions as unknown[]).length, 2);
    const sel = await httpJson(`${http.url}/sessions/select`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: "w1-a" }) });
    assert.equal(sel.status, 200); assert.equal(rig.broker.registry.selectedId(), "w1-a");
    const bad = await httpJson(`${http.url}/sessions/select`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: "stub-studio-nope" }) });
    obs(`TC-9 unknown=${bad.status} ${JSON.stringify(bad.body)}`);
    assert.equal(bad.status, 404); assert.equal(rig.broker.registry.selectedId(), "w1-a");
    const diag = await httpJson(`${http.url}/diagnostics`); assert.equal(diag.status, 200);
    let occupiedErr = "";
    try { const h2 = await startBrokerHttpServer(rig.broker, { port: http.port }); await h2.close(); } catch (e) { occupiedErr = String(e); }
    obs(`TC-9 occupied err=${occupiedErr}`);
    assert.ok(occupiedErr.length > 0, "occupied port must reject");
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-10: failed HTTP shapes 503 tools, truthful sessions/diagnostics, select 404", async () => {
  const rig = makeBroker("exit"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start(); assert.equal(rig.broker.state, "failed");
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const tools = await httpJson(`${http.url}/tools`); obs(`TC-10 tools=${tools.status} ${JSON.stringify(tools.body).slice(0, 200)}`);
    assert.equal(tools.status, 503);
    const sess = await httpJson(`${http.url}/sessions`); assert.equal(sess.status, 200);
    const diag = await httpJson(`${http.url}/diagnostics`); assert.equal(diag.status, 200); assert.ok((diag.body.diagnostics as Array<{code:string}>).some((d) => d.code === "HELPER_NOT_RESPONDING"));
    const sel = await httpJson(`${http.url}/sessions/select`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: "w1-a" }) });
    obs(`TC-10 select-failed=${sel.status}`); assert.equal(sel.status, 404);
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-11: port env matrix source contract + functional ephemeral bind", async () => {
  const src = readFileSync(MAIN_TS, "utf8");
  assert.ok(src.includes("PORT_INVALID") && src.includes("MADBLOX_BROKER_PORT") && src.includes("43117"));
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  try { await rig.broker.start(); http = await startBrokerHttpServer(rig.broker, { port: 0 }); assert.ok(http.port > 0); obs(`TC-11 ephemeral port=${http.port}`); } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-12: invalid request timeout falls back to 5000", async () => {
  assert.equal(parseBrokerTimeoutMs("abc").diagnostic?.code, "BROKER_TIMEOUT_INVALID");
  assert.equal(parseBrokerTimeoutMs("  ").diagnostic, null);
  assert.equal(DEFAULT_TIMEOUT_MS, 5000);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) { const b = new StudioMcpBroker({ command: process.execPath, requestTimeoutMs: bad }); assert.equal(b.timeoutDiagnostic?.code, "BROKER_TIMEOUT_INVALID"); }
  const rig = makeBroker("tools-timeout-long", { timeoutMs: 0 });
  try { await rig.broker.start(); const t0 = Date.now(); let settled = false; try { await rig.broker.listTools(true); } catch { settled = true; } const el = Date.now() - t0; obs(`TC-12 timeout0 elapsed=${el} settled=${settled}`); assert.ok(settled && el >= 4000 && el <= 8000, `fallback 5000 bound, got ${el} settled=${settled}`); } finally { await stopBroker(rig); }
});
test("TC-13 EXPECTED-FAIL: concurrent refresh single-flight", async () => {
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start();
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const s0 = countOf(rig, "tools/call");
    const [r1, r2] = await Promise.all([httpJson(`${http.url}/refresh`, { method: "POST" }), httpJson(`${http.url}/refresh`, { method: "POST" })]);
    const dSessions = countOf(rig, "tools/call") - s0;
    obs(`TC-13 statuses=${r1.status},${r2.status} sessionDelta=${dSessions} toolsList=${countOf(rig, "tools/list")}`);
    assert.equal(r1.status, 200); assert.equal(r2.status, 200);
    if (dSessions === 1) throw new Error("UNEXPECTED-PASS TC-13 single-flight now holds");
    assert.ok(dSessions >= 2, `known actual duplicated, got ${dSessions}`);
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-14 EXPECTED-FAIL: concurrent start + stop-during-starting", async () => {
  const rig = makeBroker("ok");
  try { await Promise.all([rig.broker.start(), rig.broker.start()]); const n = countOf(rig, "initialize"); obs(`TC-14 double-start initialize=${n} state=${rig.broker.state}`); if (n === 1) throw new Error("UNEXPECTED-PASS TC-14 double-start"); assert.ok(n >= 2); } finally { await stopBroker(rig); killStubPids(rig); }
  const rig2 = makeBroker("delay-handshake");
  try {
    const p = rig2.broker.start(); await sleep(150); await rig2.broker.stop();
    await p; await sleep(1800);
    obs(`TC-14 stop-during-starting final=${rig2.broker.state}`);
    if (rig2.broker.state === "stopped") throw new Error("UNEXPECTED-PASS TC-14 stop wins");
    assert.equal(rig2.broker.state, "ready", "known actual: stop lost to ready");
  } finally { await stopBroker(rig2); }
});
test("TC-15 EXPECTED-FAIL leg(a): stop racing refresh mutates; leg(b) select race", async () => {
  const rig = makeBroker("delay-sessions-second", { sessions: [{ studio_id: "w1-a", name: "A" }, { studio_id: "w1-b", name: "B" }] });
  let unhandled = 0; const onU = (): void => { unhandled++; }; process.on("unhandledRejection", onU);
  try {
    await rig.broker.start(); await rig.broker.refreshSessions();
    writeFileSync(rig.sessionsFile, JSON.stringify([{ studio_id: "w1-c", name: "C" }]));
    const p = rig.broker.refreshSessions().catch((e: unknown) => String(e));
    await sleep(200);
    const beforeStop = rig.broker.registry.list().map((s) => s.studioId);
    await rig.broker.stop();
    const atStop = rig.broker.registry.list().map((s) => s.studioId);
    await sleep(2600); await p;
    const after = rig.broker.registry.list().map((s) => s.studioId);
    obs(`TC-15a beforeStop=${beforeStop} atStop=${atStop} after=${after} unhandled=${unhandled}`);
    if (JSON.stringify(beforeStop) === JSON.stringify(atStop) && JSON.stringify(atStop) === JSON.stringify(after)) throw new Error("UNEXPECTED-PASS TC-15a inert");
    assert.deepEqual(after, ["w1-c"], "known actual late mutation");
    const rig2 = makeBroker("delay-sessions-second", { sessions: [{ studio_id: "w1-a", name: "A" }] });
    try { await rig2.broker.start(); await rig2.broker.refreshSessions(); writeFileSync(rig2.sessionsFile, JSON.stringify([{ studio_id: "w1-b", name: "B" }])); const rp = rig2.broker.refreshSessions().catch(() => []); rig2.broker.selectSession("w1-a"); await rp; const sel = rig2.broker.registry.selectedId(); obs(`TC-15b selected=${String(sel)} registry=${rig2.broker.registry.list().map((s) => s.studioId)}`); assert.ok(sel === null || rig2.broker.registry.list().some((s) => s.studioId === sel)); } finally { await stopBroker(rig2); }
  } finally { process.off("unhandledRejection", onU); await stopBroker(rig); }
});
test("TC-16: bounded quit wedged helper reaped, port rebindable", async () => {
  const rig = makeBroker("wedged", { timeoutMs: 1500 }); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start(); assert.equal(rig.broker.state, "ready");
    http = await startBrokerHttpServer(rig.broker, { port: 0 }); const port = http.port;
    const pid = Number(readFileSync(rig.pidFile, "utf8").trim());
    const inflight = httpJson(`${http.url}/tools?refresh=1`).catch(() => null);
    const t0 = Date.now(); await rig.broker.stop(); const el = Date.now() - t0;
    await http.close().catch(() => {}); http = null; await inflight;
    obs(`TC-16 stop elapsed=${el} pid=${pid}`);
    assert.ok(el <= 5000);
    let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) { await sleep(500); try { process.kill(pid, 0); } catch { alive = false; } }
    obs(`TC-16 pidAlive=${alive}`);
    if (alive) { try { process.kill(pid, "SIGKILL"); } catch {} }
    assert.equal(alive, false, "wedged helper must be reaped");
    const rig2 = makeBroker("ok"); try { await rig2.broker.start(); const h2 = await startBrokerHttpServer(rig2.broker, { port }); assert.equal(h2.port, port); await h2.close(); } finally { await stopBroker(rig2); }
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-17: malformed HTTP bodies 400 INVALID_REQUEST, bridge survives", async () => {
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start(); await rig.broker.refreshSessions(); rig.broker.selectSession("w1-a");
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const bodies: string[] = ["{bad json", "", "[1]", "\"x\"", "42", "null", " ".repeat(10), JSON.stringify({ studioId: 42 }), JSON.stringify({ studioId: true }), JSON.stringify({ studioId: {} }), JSON.stringify({ studioId: [] }), JSON.stringify({ studioId: "   " }), "x".repeat(70000)];
    for (const b of bodies) {
      const r = await httpJson(`${http.url}/sessions/select`, { method: "POST", headers: { "content-type": "application/json" }, body: b });
      obs(`TC-17 len=${b.length} status=${r.status}`);
      assert.equal(r.status, 400, `body ${b.slice(0, 40)}`);
      assert.equal(rig.broker.registry.selectedId(), "w1-a");
    }
    const ok = await httpJson(`${http.url}/sessions/select`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ studioId: "w1-b" }) });
    assert.equal(ok.status, 200); assert.equal(rig.broker.registry.selectedId(), "w1-b");
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-18: forged Host/Origin refusal no leak", async () => {
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start(); await rig.broker.refreshSessions();
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const addr = http.server.address(); obs(`TC-18 addr=${JSON.stringify(addr)}`);
    assert.ok(addr !== null && typeof addr === "object");
    const boundAddr = (addr as { address: string }).address; assert.equal(boundAddr, "127.0.0.1");
    const evilHostRes = await new Promise<Response | null>((resolve) => { const rq = httpReq({ host: "127.0.0.1", port: http!.port, path: "/sessions", headers: { host: "evil.example" } }, (rs) => { const chunks: Buffer[] = []; rs.on("data", (c: Buffer) => chunks.push(c)); rs.on("end", () => resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status: rs.statusCode ?? -1 }))); }); rq.on("error", () => resolve(null)); rq.end(); });
    const evilHostText = evilHostRes ? await evilHostRes.text() : "";
    const evilHostStatus = evilHostRes ? evilHostRes.status : -1;
    obs(`TC-18 evilHost=${evilHostStatus} ${evilHostText.slice(0, 150)}`);
    const evilOriginRes = await fetch(`${http.url}/diagnostics`, { headers: { origin: "https://evil.example" } }).catch(() => null);
    const evilOriginText = evilOriginRes ? await evilOriginRes.text() : "";
    const evilOriginStatus = evilOriginRes ? evilOriginRes.status : -1;
    obs(`TC-18 evilOrigin=${evilOriginStatus} ${evilOriginText.slice(0, 150)}`);
    assert.ok(evilHostStatus === 403 && !evilHostText.includes("w1-a"), "forged Host 403 no data");
    assert.ok(evilOriginStatus === 403 && !evilOriginText.includes("MULTIPLE_SESSIONS"), "forged Origin 403 no data");
    const ok = await httpJson(`${http.url}/sessions`); assert.equal(ok.status, 200);
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-19 EXPECTED-FAIL: paginated tools+sessions reach last item", async () => {
  const rig = makeBroker("paginated", { sessions: [{ studio_id: "p1", name: "P1" }, { studio_id: "p2", name: "P2" }] });
  try {
    await rig.broker.start();
    const tools = await rig.broker.listTools(true); const sessions = await rig.broker.refreshSessions();
    obs(`TC-19 tools=${tools.map((t) => t.name)} sessions=${sessions.map((s) => s.studioId)}`);
    if (tools.some((t) => t.name === "page2_tool") && sessions.some((s) => s.studioId === "p2")) throw new Error("UNEXPECTED-PASS TC-19 pagination");
    assert.ok(!tools.some((t) => t.name === "page2_tool"), "known actual: only page1 tools");
    assert.ok(!sessions.some((s) => s.studioId === "p2"), "known actual: only page1 sessions");
  } finally { await stopBroker(rig); }
});
test("TC-20 EXPECTED-FAIL: failed/empty tools never seed cache", async () => {
  const rig = makeBroker("tools-error-second");
  try {
    await rig.broker.start(); const ok = await rig.broker.listTools(); assert.ok(ok.length > 0);
    await assert.rejects(rig.broker.listTools(true));
    const c = countOf(rig, "tools/list"); const served = await rig.broker.listTools().catch(() => []);
    obs(`TC-20a afterFail before=${c} now=${countOf(rig, "tools/list")} servedLen=${served.length}`);
    if (countOf(rig, "tools/list") > c) throw new Error("UNEXPECTED-PASS TC-20a stale not served");
    assert.equal(countOf(rig, "tools/list"), c, "known actual: stale served");
  } finally { await stopBroker(rig); }
  const rig2 = makeBroker("empty-tools"); let http: BrokerHttpHandle | null = null;
  try {
    await rig2.broker.start();
    http = await startBrokerHttpServer(rig2.broker, { port: 0 });
    await rig2.broker.listTools(); const c1 = countOf(rig2, "tools/list");
    await rig2.broker.listTools(); const c2 = countOf(rig2, "tools/list");
    const r = await httpJson(`${http.url}/tools`);
    obs(`TC-20b empty counts ${c1}->${c2} http=${r.status}`);
    if (c2 > c1) throw new Error("UNEXPECTED-PASS TC-20b empty not cached");
    assert.equal(c2, c1, "known actual: empty cached");
    assert.equal(r.status, 200);
  } finally { await http?.close().catch(() => {}); await stopBroker(rig2); }
});
// ---------- Fake DOM (TC-22..28) ----------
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
async function settleDom(): Promise<void> { for (let i = 0; i < 4; i++) await sleep(0); }
interface FakeApi { refresh: () => Promise<unknown>; select: (id: string) => Promise<unknown>; setApprovalMode: (m: string) => Promise<unknown>; approvalDecision: (id: string, a: boolean) => Promise<unknown>; explorerTree: () => Promise<unknown>; chatSend: (p: unknown) => Promise<unknown>; onApprovalRequest: (fn: (r: unknown) => void) => void; }
function snap(over: Record<string, unknown> = {}): Record<string, unknown> { return { state: "ready", helperPath: "/stub/StudioMCP", port: 43117, diagnostics: [], sessions: [{ studioId: "a", name: "Alpha" }, { studioId: "b", name: "Beta" }], selectedStudioId: null, approvalMode: "read_only", tools: [], toolsError: null, ...over }; }
async function makeRenderer(overrides: Partial<FakeApi> = {}, opts: { absent?: boolean; snapshot?: () => Promise<unknown> } = {}) {
  const els = new Map<string, FakeEl>(); for (const id of RENDERER_IDS) els.set(id, new FakeEl("div"));
  els.get("approval-prompt")!.hidden = true;
  let handler: ((r: unknown) => void) | null = null;
  const api: FakeApi = { refresh: opts.snapshot ?? (async () => snap()), select: async () => ({ ok: true, selectedStudioId: "b", diagnostics: [] }), setApprovalMode: async (m: string) => ({ ok: true, approvalMode: m }), approvalDecision: async () => ({ ok: true }), explorerTree: async () => ({ tree: null, diagnostics: [] }), chatSend: async () => ({ providerText: "", steps: [], diagnostics: [] }), onApprovalRequest: (fn) => { handler = fn; }, ...overrides };
  if (!overrides.onApprovalRequest) api.onApprovalRequest = (fn) => { handler = fn; };
  const document = { getElementById: (id: string) => els.get(id) ?? null, createElement: (t: string) => new FakeEl(t), createTextNode: (t: string) => { const e = new FakeEl("#text"); e.textContent = t; return e; } };
  const window: Record<string, unknown> = opts.absent ? {} : { madbloxBroker: api };
  vm.runInNewContext(readFileSync(APP_JS, "utf8"), { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settleDom();
  return { els, api, fireApproval: (r: unknown) => handler?.(r) };
}
function allText(el: FakeEl): string { return el.textContent; }
function findTag(el: FakeEl, tag: string, out: FakeEl[] = []): FakeEl[] { for (const c of el.children) { if (c.tagName === tag) out.push(c); findTag(c, tag, out); } return out; }
test("TC-22: bridge status + diagnostics rendering fake-DOM", async () => {
  const { els } = await makeRenderer({}, { snapshot: async () => snap({ diagnostics: [{ code: "MULTIPLE_SESSIONS", severity: "warn", message: "m", hint: "h" }] }) });
  const st = allText(els.get("bridge-status")!); obs(`TC-22 status=${st}`);
  assert.ok(st.includes("ready") && st.includes("127.0.0.1:43117"));
  const diag = els.get("diagnostics")!; assert.equal(diag.children.length, 1); assert.ok((diag.children[0].className || "").includes("diag-warn")); assert.ok(allText(diag).includes("MULTIPLE_SESSIONS") && allText(diag).includes("Hint: h"));
  const r2 = await makeRenderer({}, { snapshot: async () => snap({ diagnostics: [] }) });
  assert.equal(allText(r2.els.get("diagnostics")!), "No diagnostics reported.");
  const r3 = await makeRenderer({}, { absent: true });
  assert.ok(allText(r3.els.get("bridge-status")!).includes("Preload bridge unavailable"));
  let call = 0; const seq = [snap({ sessions: [{ studioId: "a", name: "A" }] }), snap({ sessions: [] })];
  const r4 = await makeRenderer({}, { snapshot: async () => seq[Math.min(call++, seq.length - 1)] });
  await r4.els.get("refresh-button")!.dispatch("click"); await settleDom();
  assert.equal(r4.els.get("session-picker")!.children.length, 1, "no stale accumulation");
});
test("TC-23: picker rendering/selection/placeholder fake-DOM", async () => {
  const zero = await makeRenderer({}, { snapshot: async () => snap({ sessions: [] }) });
  const zp = zero.els.get("session-picker")!; assert.equal(zp.disabled, true); assert.equal(zp.children.length, 1); assert.ok(allText(zp).includes("No open Studio sessions reported"));
  const one = await makeRenderer({}, { snapshot: async () => snap({ sessions: [{ studioId: "only", name: "Only" }] }) });
  assert.ok(allText(one.els.get("selection-status")!).includes("One session open"));
  const manySess = Array.from({ length: 20 }, (_, i) => ({ studioId: `s${i}`, name: `P${i}` }));
  let selectCalls = 0; let lastSnap: Record<string, unknown> = snap({ sessions: manySess });
  const many = await makeRenderer({ select: async (id: string) => { selectCalls++; lastSnap = snap({ sessions: manySess, selectedStudioId: id }); return { ok: true, selectedStudioId: id, diagnostics: [] }; }, refresh: async () => lastSnap }, { snapshot: async () => lastSnap });
  const picker = many.els.get("session-picker")!;
  assert.equal(picker.children.length, 21); assert.ok(allText(many.els.get("selection-status")!).includes("Multiple sessions open"));
  picker.value = ""; await picker.dispatch("change"); await settleDom(); assert.equal(selectCalls, 0, "placeholder re-choice no select");
  picker.value = "s5"; await picker.dispatch("change"); await settleDom(); assert.equal(selectCalls, 1);
  assert.ok(allText(many.els.get("selection-status")!).includes("Selected studio_id: s5"));
  await many.els.get("refresh-button")!.dispatch("click"); await settleDom();
  assert.ok(allText(picker).includes("Session selected below"));
});
test("TC-24: tools surface states fake-DOM", async () => {
  const err = await makeRenderer({}, { snapshot: async () => snap({ toolsError: "boom TEET" }) });
  const et = err.els.get("tools")!; assert.equal(et.children.length, 1); assert.ok((et.children[0].className || "").includes("tool-error")); assert.ok(allText(et).includes("boom TEET"));
  const empty = await makeRenderer({}, { snapshot: async () => snap({ tools: [], diagnostics: [{ code: "HELPER_NOT_RESPONDING", severity: "error", message: "down", hint: "fix" }] }) });
  assert.ok(allText(empty.els.get("tools")!).includes("No tools listed (broker not connected"));
  const good = await makeRenderer({}, { snapshot: async () => snap({ tools: [{ name: "list_roblox_studios", description: "list stub", toolClass: "read" }, { name: "multi_edit" }] }) });
  const gt = good.els.get("tools")!; assert.equal(gt.children.length, 2); assert.ok(gt.children.every((c) => (c.className || "").includes("tool"))); assert.ok(allText(gt).includes("list stub"));
});
test("TC-25: malformed tools entries skipped fake-DOM", async () => {
  const mixed = await makeRenderer({}, { snapshot: async () => snap({ tools: [{ name: "good1" }, {}, { name: 42 }, { name: true }, { name: {} }, { name: null }, { name: "" }, { name: "  " }, null, "str", { name: "good2" }] }) });
  const t = mixed.els.get("tools")!; obs(`TC-25 count=${t.children.length} text=${allText(t)}`);
  assert.equal(t.children.length, 2); assert.ok(!allText(t).includes("undefined") && !allText(t).includes("[object"));
  const allBad = await makeRenderer({}, { snapshot: async () => snap({ tools: [{}, { name: "" }, null] }) });
  assert.ok(allText(allBad.els.get("tools")!).includes("No tools listed (broker not connected"));
});
test("TC-26: stale-selection renderer leg fake-DOM", async () => {
  let mode = 0;
  const snaps = [snap({ sessions: [{ studioId: "a", name: "A" }], selectedStudioId: "a" }), snap({ sessions: [], selectedStudioId: null }), snap({ sessions: [{ studioId: "b", name: "B" }], selectedStudioId: null })];
  const { els } = await makeRenderer({}, { snapshot: async () => snaps[Math.min(mode, snaps.length - 1)] });
  mode = 1; await els.get("refresh-button")!.dispatch("click"); await settleDom();
  assert.equal(els.get("session-picker")!.value, "");
  assert.ok(allText(els.get("selection-status")!).includes("Open a place in Studio"));
  mode = 2; await els.get("refresh-button")!.dispatch("click"); await settleDom();
  const picker = els.get("session-picker")!; assert.ok(picker.children.every((c) => !c.selected), "remaining never auto-selected");
  assert.ok(allText(els.get("selection-status")!).includes("One session open"));
});
test("TC-27: markup injection renders as text only fake-DOM", async () => {
  const payload = "<img src=x onerror=alert(1)>";
  const { els } = await makeRenderer({}, { snapshot: async () => snap({ sessions: [{ studioId: "a", name: payload }], tools: [{ name: "t1", description: payload }] }) });
  const picker = els.get("session-picker")!; obs(`TC-27 pickerText=${allText(picker)}`);
  assert.ok(allText(picker).includes(payload)); assert.ok(allText(els.get("tools")!).includes(payload));
  assert.equal(findTag(picker, "IMG").length, 0); assert.equal(findTag(els.get("tools")!, "IMG").length, 0);
});
test("TC-28: approval prompt basics fake-DOM", async () => {
  const decisions: Array<[string, boolean]> = []; const modes: string[] = [];
  const { els, fireApproval } = await makeRenderer({ approvalDecision: async (id: string, a: boolean) => { decisions.push([id, a]); return { ok: true }; }, setApprovalMode: async (m: string) => { modes.push(m); return { ok: true, approvalMode: m }; } });
  const prompt = els.get("approval-prompt")!;
  fireApproval({ id: "req-1", toolName: "multi_edit", toolClass: "write", summary: "edit it", timeoutMs: 30000 }); await settleDom();
  assert.equal(prompt.hidden, false); assert.ok(allText(els.get("approval-summary")!).includes("edit it"));
  await els.get("approval-approve")!.dispatch("click"); await settleDom();
  assert.deepEqual(decisions, [["req-1", true]]); assert.equal(prompt.hidden, true);
  fireApproval({ id: "req-2", toolName: "multi_edit", toolClass: "write", summary: "second", timeoutMs: 30000 }); await settleDom();
  await els.get("approval-deny")!.dispatch("click"); await settleDom();
  assert.deepEqual(decisions, [["req-1", true], ["req-2", false]]); assert.equal(prompt.hidden, true);
  const modeEl = els.get("approval-mode")!; modeEl.value = "full_auto"; await modeEl.dispatch("change"); await settleDom();
  modeEl.value = "read_only"; await modeEl.dispatch("change"); await settleDom();
  obs(`TC-28 modes=${modes.join(",")}`);
  assert.deepEqual(modes, ["full_auto", "read_only"]);
});
function runCli(env: Record<string, string>): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI_JS], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 30000 });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}
test("TC-29: CLI child end-to-end stub success exit 0", async () => {
  const dir = mkTmp(); const cnt = join(dir, "c.txt"); writeFileSync(cnt, "");
  const r = runCli({ MADBLOX_STUDIO_MCP_CMD: `${process.execPath} ${stubCache.path}`, TEET_MODE: "ok", TEET_COUNT_FILE: cnt, TEET_SESSIONS_JSON: JSON.stringify([{ studio_id: "cli-a", name: "CLI A" }]) });
  obs(`TC-29a exit=${r.status} out=${r.out.slice(0, 400)} err=${r.err.slice(0, 200)}`);
  assert.equal(r.status, 0); assert.ok(r.out.includes("cli-a")); assert.ok(r.out.includes("list_roblox_studios"));
  const dir2 = mkTmp(); const cnt2 = join(dir2, "c.txt"); writeFileSync(cnt2, "");
  const r2 = runCli({ MADBLOX_STUDIO_MCP_CMD: `${process.execPath} ${stubCache.path}`, TEET_MODE: "ok", TEET_COUNT_FILE: cnt2 });
  obs(`TC-29b exit=${r2.status} out=${r2.out.slice(0, 400)}`);
  assert.equal(r2.status, 0); assert.ok(!r2.out.includes("*selected*"), "multi-session none auto-guessed");
});
test("TC-30: CLI child failure modes exit 2 quickly", async () => {
  const cases: Array<{ name: string; env: Record<string, string>; code: string }> = [
    { name: "missing", env: { MADBLOX_STUDIO_MCP_PATH: "/nonexistent/helper-teet" }, code: "HELPER_MISSING" },
    { name: "exit", env: { MADBLOX_STUDIO_MCP_CMD: `${process.execPath} ${stubCache.path}`, TEET_MODE: "exit" }, code: "HELPER_NOT_RESPONDING" },
    { name: "garbage", env: { MADBLOX_STUDIO_MCP_CMD: `${process.execPath} ${stubCache.path}`, TEET_MODE: "garbage", MADBLOX_BROKER_TIMEOUT_MS: "2000" }, code: "HELPER_NOT_RESPONDING" },
  ];
  for (const c of cases) {
    const t0 = Date.now(); const r = runCli(c.env); const el = Date.now() - t0;
    obs(`TC-30 ${c.name} exit=${r.status} elapsed=${el} out=${(r.out + r.err).slice(0, 300)}`);
    assert.equal(r.status, 2); assert.ok((r.out + r.err).includes(c.code), `${c.name} expected ${c.code}`);
    assert.ok(el < 15000);
  }
});
test("TC-31 EXPECTED-FAIL leg(b): helper dies mid-refresh both causes kept", async () => {
  // Leg(a): sessions succeed, helper dies on tools/list -> sessions current, tools failure surfaced, no rollback.
  const rig = makeBroker("die-after-sessions"); let http: BrokerHttpHandle | null = null;
  try {
    await rig.broker.start();
    http = await startBrokerHttpServer(rig.broker, { port: 0 });
    const r = await httpJson(`${http.url}/refresh`, { method: "POST" });
    obs(`TC-31 leg(a) refresh=${r.status} sessions=${rig.broker.registry.list().map((s) => s.studioId)} codes=${codes(rig.broker).join(",")}`);
    assert.ok(rig.broker.registry.list().length > 0, "leg(a): succeeded sessions leg current, never rolled back");
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
  // Leg(b): both legs fail with distinct causes under the same diagnostic code -> recordFailure dedupe overwrites first cause.
  const rig2 = makeBroker("both-error");
  try {
    await rig2.broker.start();
    await assert.rejects(rig2.broker.refreshSessions());
    const afterSessions = rig2.broker.diagnostics().map((d) => `${d.code}:${d.message}`).join(" | ");
    await assert.rejects(rig2.broker.listTools(true));
    const afterTools = rig2.broker.diagnostics().map((d) => `${d.code}:${d.message}`).join(" | ");
    obs(`TC-31 leg(b) afterSessions=${afterSessions.slice(0, 220)}`);
    obs(`TC-31 leg(b) afterTools=${afterTools.slice(0, 220)}`);
    const sessionsCauseKept = afterTools.includes("sessions boom TEET");
    if (sessionsCauseKept) throw new Error("UNEXPECTED-PASS TC-31 both causes preserved");
    assert.ok(afterSessions.includes("sessions boom TEET") && afterTools.includes("tools boom TEET") && !sessionsCauseKept, "known actual leg(b): sessions cause overwritten by tools cause");
  } finally { await stopBroker(rig2); }
});
test("TC-32 EXPECTED-FAIL: timed-out late inert, recovery, diagnostic persists", async () => {
  const rig = makeBroker("tools-timeout", { timeoutMs: 2000 });
  let unhandled = 0; const onU = (): void => { unhandled++; }; process.on("unhandledRejection", onU);
  try {
    await rig.broker.start();
    await assert.rejects(rig.broker.listTools(true));
    const codesAfterTimeout = codes(rig.broker);
    await sleep(2000);
    const tools2 = await rig.broker.listTools(true);
    const codesAfterRecovery = codes(rig.broker);
    obs(`TC-32 afterTimeout=${codesAfterTimeout} afterRecovery=${codesAfterRecovery} tools2=${tools2.length} unhandled=${unhandled} count=${countOf(rig, "tools/list")}`);
    assert.ok(tools2.length > 0, "recovery same client");
    assert.equal(unhandled, 0);
    const timeoutPersisted = codesAfterRecovery.includes("HELPER_NOT_RESPONDING");
    if (!timeoutPersisted) throw new Error("UNEXPECTED-PASS TC-32 diagnostic replaced");
    assert.ok(timeoutPersisted, "known actual: timeout diagnostic persists");
  } finally { process.off("unhandledRejection", onU); await stopBroker(rig); }
});
test("TC-33: refresh recovery (a) client-live (b) spawn-failure", async () => {
  const rig = makeBroker("ok", { sessions: [] });
  try {
    await rig.broker.start(); await rig.broker.refreshSessions(); assert.ok(codes(rig.broker).includes("NO_SESSIONS"));
    writeFileSync(rig.sessionsFile, JSON.stringify([{ studio_id: "rec-a", name: "Rec" }]));
    await rig.broker.refreshSessions();
    obs(`TC-33a init=${countOf(rig, "initialize")} sessions=${rig.broker.registry.list().map((s) => s.studioId)} codes=${codes(rig.broker).join(",")}`);
    assert.equal(countOf(rig, "initialize"), 1, "no relaunch");
    assert.equal(rig.broker.registry.list().length, 1);
    assert.ok(!codes(rig.broker).includes("NO_SESSIONS"));
  } finally { await stopBroker(rig); }
  const bad = new StudioMcpBroker({ command: "/nonexistent/helper-teet", env: { ...process.env }, requestTimeoutMs: 2000 });
  await bad.start(); assert.equal(bad.state, "failed");
  await assert.rejects(bad.refreshSessions(), BrokerNotReadyError);
  assert.equal(bad.state, "failed", "refresh alone no respawn");
});
test("TC-34: stale selection end-to-end + failed-refresh retention", async () => {
  const rig = makeBroker("ok", { sessions: [{ studio_id: "a", name: "A" }, { studio_id: "b", name: "B" }] });
  try {
    await rig.broker.start(); await rig.broker.refreshSessions(); assert.equal(rig.broker.selectSession("a"), true);
    writeFileSync(rig.sessionsFile, JSON.stringify([{ studio_id: "b", name: "B" }]));
    await rig.broker.refreshSessions();
    obs(`TC-34 after omit selected=${String(rig.broker.registry.selectedId())} registry=${rig.broker.registry.list().map((s) => s.studioId)}`);
    assert.equal(rig.broker.registry.selectedId(), null);
    assert.equal(rig.broker.selectSession("b"), true);
    writeFileSync(rig.sessionsFile, JSON.stringify([{ studio_id: "b", name: "B" }, { studio_id: "c", name: "C" }]));
    await rig.broker.refreshSessions(); assert.equal(rig.broker.registry.selectedId(), "b");
  } finally { await stopBroker(rig); }
  const rig2 = makeBroker("sessions-error-second", { sessions: [{ studio_id: "a", name: "A" }] });
  try {
    await rig2.broker.start(); await rig2.broker.refreshSessions(); rig2.broker.selectSession("a");
    await assert.rejects(rig2.broker.refreshSessions());
    obs(`TC-34 failed-refresh registry=${rig2.broker.registry.list().map((s) => s.studioId)} selected=${String(rig2.broker.registry.selectedId())}`);
    assert.deepEqual(rig2.broker.registry.list().map((s) => s.studioId), ["a"]); assert.equal(rig2.broker.registry.selectedId(), "a");
  } finally { await stopBroker(rig2); }
});
test("TC-35: approval gate end-to-end basics via HTTP", async () => {
  const rig = makeBroker("ok"); let http: BrokerHttpHandle | null = null;
  let promptAnswer: boolean | "never" = true; let promptCount = 0;
  try {
    await rig.broker.start(); await rig.broker.refreshSessions();
    http = await startBrokerHttpServer(rig.broker, { port: 0, approvalMode: "read_only", approvalTimeoutMs: 400, approvalCallback: async () => { promptCount++; if (promptAnswer === "never") return new Promise<boolean>(() => {}); return promptAnswer; } });
    const callTool = (): Promise<{ status: number; body: JsonBody }> => httpJson(`${http!.url}/tools/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "multi_edit", arguments: {} }) });
    const execCount = (): number => countOf(rig, "tools/call") - 1;
    let r = await callTool(); obs(`TC-35 read_only=${r.status} ${JSON.stringify(r.body).slice(0, 200)} exec=${execCount()}`);
    assert.equal(r.status, 403); assert.equal(execCount(), 0);
    http.gate.setMode("approve_edits"); promptAnswer = true; r = await callTool(); obs(`TC-35 approve=${r.status} exec=${execCount()}`); assert.equal(r.status, 200); assert.equal(execCount(), 1);
    promptAnswer = false; r = await callTool(); obs(`TC-35 deny=${r.status} exec=${execCount()}`); assert.equal(r.status, 403); assert.equal(execCount(), 1);
    promptAnswer = "never"; r = await callTool(); obs(`TC-35 timeout=${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); assert.equal(r.status, 403); assert.ok(JSON.stringify(r.body).includes("TOOL_APPROVAL_TIMEOUT"));
    http.gate.setMode("full_auto"); const pc = promptCount; r = await callTool(); obs(`TC-35 full_auto=${r.status} promptsDelta=${promptCount - pc} exec=${execCount()}`); assert.equal(r.status, 200); assert.equal(promptCount, pc);
  } finally { await http?.close().catch(() => {}); await stopBroker(rig); }
});
test("TC-36 LIVE headline AC-1", { skip: "LIVE-UNVERIFIED: no real Studio/Electron in this env (dr-open.md)" }, () => {});
test("TC-37 LIVE headline AC-12", { skip: "LIVE-UNVERIFIED: no real Studio in this env (dr-open.md)" }, () => {});
test("TC-38 LIVE/GUI headline AC-13", { skip: "UNVERIFIED-LIVE/GUI: no real Electron window in this env" }, () => {});
test("TC-39 deferred GUI package", { skip: "UNVERIFIED-GUI: bbox/computed/keyboard legs need real Electron (dr-open.md)" }, () => {});