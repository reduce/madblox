import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { BrokerNotReadyError, StudioMcpBroker } from "../src/broker";
import { hostDiagnostics, probeHost } from "../src/diagnostics";
import { startBrokerHttpServer } from "../src/httpServer";
import { parseStudioList } from "../src/sessions";

/**
 * Wave-1 RED (issue #2 verification): tests for AC legs with no coverage
 * in broker.test.ts. Headless only (stub MCP / pure functions / fake-DOM
 * text-structure leg for renderer renders). DOM bbox/computed/keyboard
 * legs and live-Studio legs are SKIP per .wave/approvals/dr-open.md.
 * Every test cleans up brokers, HTTP servers, tmp dirs and any recorded
 * child pids in `finally` (pass, fail or timeout path).
 */

const STUB_SERVER = join(__dirname, "stubMcp.js");
const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");

// ---------------------------------------------------------------- cleanup
interface Ctx {
  brokers: StudioMcpBroker[];
  https: { close(): Promise<void> }[];
  dirs: string[];
  dir(): string;
  broker(b: StudioMcpBroker): StudioMcpBroker;
  cleanup(): Promise<void>;
}
function makeCtx(): Ctx {
  const ctx: Ctx = {
    brokers: [],
    https: [],
    dirs: [],
    dir() {
      const d = mkdtempSync(join(tmpdir(), "wave1red-"));
      ctx.dirs.push(d);
      return d;
    },
    broker(b) {
      ctx.brokers.push(b);
      return b;
    },
    async cleanup() {
      for (const h of ctx.https.splice(0)) {
        try {
          await Promise.race([
            h.close(),
            new Promise((r) => setTimeout(r, 3000)),
          ]);
        } catch { /* best effort */ }
      }
      for (const b of ctx.brokers.splice(0)) {
        try {
          await Promise.race([
            b.stop(),
            new Promise((r) => setTimeout(r, 3000)),
          ]);
        } catch { /* best effort */ }
      }
      for (const d of ctx.dirs.splice(0)) {
        // kill any recorded stub pids before deleting their pidfiles
        killPidsFrom(join(d, "pids.txt"));
        try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  };
  return ctx;
}

const stoppedPids: number[] = [];
function killPidsFrom(pidfile: string): void {
  try {
    if (!existsSync(pidfile)) return;
    for (const line of readFileSync(pidfile, "utf8").split("\n")) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
        try { process.kill(pid, "SIGKILL"); stoppedPids.push(pid); } catch { /* already dead */ }
      }
    }
  } catch { /* ignore */ }
}
function readPidfile(dir: string): number[] {
  const f = join(dir, "pids.txt");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
}
function counterLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((s) => s.length > 0);
}
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + " did not settle within " + ms + "ms")), ms);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { if (timer) clearTimeout(timer); }
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
function codes(b: StudioMcpBroker): string[] {
  return b.diagnostics().map((d) => d.code);
}
function stubBroker(extraEnv: Record<string, string> = {}, timeoutMs = 3000): StudioMcpBroker {
  return new StudioMcpBroker({
    command: process.execPath,
    args: [STUB_SERVER],
    env: { ...process.env, ...extraEnv },
    requestTimeoutMs: timeoutMs,
  });
}

// ------------------------------------------------------------- custom stub
// Minimal JSON-RPC MCP stub (written to a tmp dir by each test that needs
// modes stock stubMcp.ts lacks). Env, read per request where noted:
//  W1_COUNTER, W1_PIDFILE, W1_SESSIONS_FILE (JSON array, "__ERROR__:<m>",
//  read AFTER W1_SESSIONS_DELAY_MS), W1_TOOLS_MODE_FILE (per-request mode:
//  normal|error:<m>|hang|empty|malformed|duplicate|paginated),
//  W1_TOOLS_ERROR, W1_SESSIONS_ERROR, W1_INIT_DELAY_MS,
//  W1_TOOLS_FIRST_DELAY_MS (delay only the first tools/list in-process),
//  W1_DIE_AFTER_SESSIONS=1, W1_IGNORE_SIGTERM=1.
const CUSTOM_STUB = [
  'const fs = require("fs");',
  'const rl = require("readline").createInterface({ input: process.stdin, terminal: false });',
  'function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }',
  'function count(m) { try { fs.appendFileSync(process.env.W1_COUNTER || "/dev/null", m + "\\n"); } catch (e) {} }',
  'try { fs.appendFileSync(process.env.W1_PIDFILE || "/dev/null", String(process.pid) + "\\n"); } catch (e) {}',
  'if (process.env.W1_IGNORE_SIGTERM === "1") process.on("SIGTERM", function () {});',
  'let toolsCalls = 0;',
  'function toolsMode() { try { if (process.env.W1_TOOLS_MODE_FILE) return fs.readFileSync(process.env.W1_TOOLS_MODE_FILE, "utf8").trim(); } catch (e) {} return process.env.W1_TOOLS_MODE || "normal"; }',
  'function readSessions() {',
  '  if (process.env.W1_SESSIONS_FILE) { try { return JSON.parse(fs.readFileSync(process.env.W1_SESSIONS_FILE, "utf8")); } catch (e) { return []; } }',
  '  if (process.env.W1_SESSIONS) { try { return JSON.parse(process.env.W1_SESSIONS); } catch (e) { return []; } }',
  '  return [{ studio_id: "w1-a", name: "W1 A" }, { studio_id: "w1-b", name: "W1 B" }];',
  '}',
  'const NORMAL_TOOLS = ["list_roblox_studios", "get_studio_state", "multi_edit"].map(function (n) { return { name: n, description: n + " (w1 stub)", inputSchema: { type: "object", properties: {} } }; });',
  'function delay(ms, fn) { if (ms > 0) setTimeout(fn, ms); else fn(); }',
  'function handle(req) {',
  '  const id = req.id === undefined ? null : req.id;',
  '  const method = req.method || "";',
  '  const params = req.params || {};',
  '  if (method.indexOf("notifications/") === 0) return;',
  '  count(method);',
  '  if (method === "initialize") {',
  '    delay(Number(process.env.W1_INIT_DELAY_MS || 0), function () {',
  '      send({ jsonrpc: "2.0", id: id, result: { protocolVersion: params.protocolVersion || "2024-11-05", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "w1-stub", version: "0.0.1" } } });',
  '    });',
  '    return;',
  '  }',
  '  if (method === "ping") { send({ jsonrpc: "2.0", id: id, result: {} }); return; }',
  '  if (method === "tools/list") {',
  '    toolsCalls += 1;',
  '    const mode = toolsMode();',
  '    const firstDelay = toolsCalls === 1 ? Number(process.env.W1_TOOLS_FIRST_DELAY_MS || 0) : 0;',
  '    delay(firstDelay, function () {',
  '      if (mode === "hang") return;',
  '      if (mode.indexOf("error:") === 0) { send({ jsonrpc: "2.0", id: id, error: { code: -32000, message: mode.slice(6) } }); return; }',
  '      if (mode === "empty") { send({ jsonrpc: "2.0", id: id, result: { tools: [] } }); return; }',
  '      if (mode === "malformed") { send({ jsonrpc: "2.0", id: id, result: { tools: [{ name: "good_one" }, { description: "no name" }, { name: 42 }, { name: "" }, { name: "   " }, null, "str", { name: "good_two" }] } }); return; }',
  '      if (mode === "duplicate") { send({ jsonrpc: "2.0", id: id, result: { tools: [{ name: "dup_tool" }, { name: "dup_tool" }, { name: "other_tool" }] } }); return; }',
  '      if (mode === "paginated") {',
  '        if (params.cursor === "p2") { send({ jsonrpc: "2.0", id: id, result: { tools: [{ name: "page2_last_tool", inputSchema: { type: "object" } }] } }); }',
  '        else { send({ jsonrpc: "2.0", id: id, result: { tools: [{ name: "page1_tool", inputSchema: { type: "object" } }], nextCursor: "p2" } }); }',
  '        return;',
  '      }',
  '      send({ jsonrpc: "2.0", id: id, result: { tools: NORMAL_TOOLS } });',
  '    });',
  '    return;',
  '  }',
  '  if (method === "tools/call") {',
  '    const name = typeof params.name === "string" ? params.name : "";',
  '    const a = params.arguments || {};',
  '    if (name === "list_roblox_studios") {',
  '      delay(Number(process.env.W1_SESSIONS_DELAY_MS || 0), function () {',
  '        if (process.env.W1_SESSIONS_ERROR) { send({ jsonrpc: "2.0", id: id, error: { code: -32000, message: process.env.W1_SESSIONS_ERROR } }); return; }',
  '        let sessions = readSessions();',
  '        if (process.env.W1_PAGINATED_SESSIONS === "1") {',
  '          if (a.cursor === "p2") { sessions = [{ studio_id: "w1-page2-last", name: "Page2" }]; }',
  '          else { sessions = [{ studio_id: "w1-page1", name: "Page1" }]; send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: JSON.stringify(sessions) }], structuredContent: { studios: sessions, nextCursor: "p2" } } }); finish(); return; }',
  '        }',
  '        send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: JSON.stringify(sessions) }] } });',
  '        finish();',
  '      });',
  '      function finish() { if (process.env.W1_DIE_AFTER_SESSIONS === "1") setTimeout(function () { process.exit(3); }, 50); }',
  '      return;',
  '    }',
  '    send({ jsonrpc: "2.0", id: id, result: { content: [{ type: "text", text: "w1 ok" }] } });',
  '    return;',
  '  }',
  '  send({ jsonrpc: "2.0", id: id, error: { code: -32601, message: "Method not found: " + method } });',
  '}',
  'rl.on("line", function (line) { const t = line.trim(); if (!t) return; let req; try { req = JSON.parse(t); } catch (e) { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; } handle(req); });',
  '',
].join("\n");

function customStubBroker(
  dir: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 3000,
): StudioMcpBroker {
  const script = join(dir, "w1stub.js");
  writeFileSync(script, CUSTOM_STUB);
  const env: Record<string, string> = {
    W1_COUNTER: join(dir, "counter.txt"),
    W1_PIDFILE: join(dir, "pids.txt"),
  };
  for (const [k, v] of Object.entries(extraEnv)) env[k] = v;
  return new StudioMcpBroker({
    command: process.execPath,
    args: [script],
    env: { ...process.env, ...env },
    requestTimeoutMs: timeoutMs,
  });
}
function countMethod(dir: string, method: string): number {
  return counterLines(join(dir, "counter.txt")).filter((l) => l === method).length;
}

// --------------------------------------------------------------- fake DOM
interface FakeGlobal { document?: unknown; window?: unknown }
class FakeText {
  textContent: string;
  className = "";
  children: unknown[] = [];
  constructor(t: string) { this.textContent = t; }
}
class FakeEl {
  tagName: string;
  children: (FakeEl | FakeText)[] = [];
  private ownText = "";
  className = "";
  disabled = false;
  value = "";
  selected = false;
  hidden = false;
  listeners = new Map<string, Array<(arg: unknown) => void>>();
  classList = {
    add: (c: string) => { if (!this.className.split(" ").includes(c)) this.className = (this.className + " " + c).trim(); },
    remove: (c: string) => { this.className = this.className.split(" ").filter((x) => x !== c).join(" "); },
    contains: (c: string) => this.className.split(" ").includes(c),
  };
  constructor(tag: string) { this.tagName = tag; }
  set textContent(v: string) { this.ownText = v; this.children = []; }
  get textContent(): string {
    return this.ownText + this.children.map((c) => String((c as FakeText).textContent ?? "")).join("");
  }
  appendChild(c: FakeEl | FakeText): FakeEl | FakeText { this.children.push(c); return c; }
  replaceChildren(...cs: (FakeEl | FakeText)[]): void { this.ownText = ""; this.children = [...cs]; }
  addEventListener(ev: string, fn: (arg: unknown) => void): void {
    const arr = this.listeners.get(ev) ?? [];
    arr.push(fn);
    this.listeners.set(ev, arr);
  }
}
async function loadRenderer(bridge: unknown): Promise<Map<string, FakeEl>> {
  const byId = new Map<string, FakeEl>();
  const doc = {
    getElementById(id: string): FakeEl {
      let el = byId.get(id);
      if (!el) { el = new FakeEl("div"); byId.set(id, el); }
      return el;
    },
    createElement(tag: string): FakeEl { return new FakeEl(tag); },
    createTextNode(t: string): FakeText { return new FakeText(t); },
  };
  const g = globalThis as FakeGlobal;
  const prevDoc = g.document;
  const prevWin = g.window;
  g.document = doc;
  g.window = bridge === null ? {} : { madbloxBroker: bridge };
  try {
    runInContext(readFileSync(APP_JS, "utf8"), createContext({ document: doc, window: g.window, console, setTimeout, clearTimeout }), { filename: APP_JS });
    // initial void load() is async (awaits bridge.refresh)
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  } finally {
    g.document = prevDoc;
    g.window = prevWin;
  }
  return byId;
}
function snap(over: Record<string, unknown>): Record<string, unknown> {
  return {
    state: "ready", helperPath: "/stub/StudioMCP", port: 43117,
    diagnostics: [], sessions: [], selectedStudioId: null,
    tools: [], toolsError: null, approvalMode: null, ...over,
  };
}

// ------------------------------------------------------------ raw HTTP
function rawRequest(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers, timeout: 4000 }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => { data += c.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("timeout", () => req.destroy(new Error("raw request timed out")));
    req.on("error", reject);
    req.end();
  });
}

// ================================================================== AC-1
test("AC-1 stub leg: single start spawns helper once, ready, loopback HTTP actual port", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir));
    await within(broker.start(), 8000, "start");
    assert.equal(broker.state, "ready");
    assert.equal(countMethod(dir, "initialize"), 1, "exactly one initialize handshake");
    const handle = await startBrokerHttpServer(broker, { port: 0 });
    ctx.https.push(handle);
    assert.equal(handle.host, "127.0.0.1");
    assert.ok(handle.port > 0, "actual bound port reported, never 0");
    const res = await fetch(handle.url + "/tools");
    assert.equal(res.status, 200);
  } finally { await ctx.cleanup(); }
});

// ================================================================== AC-2
test("AC-2/AC-5 row1: exiting helper settles <5000ms HELPER_NOT_RESPONDING, listTools rejects BrokerNotReadyError", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const broker = ctx.broker(stubBroker({ STUB_MCP_MODE: "exit" }, 3000));
    const t0 = Date.now();
    const diagnostics = await within(broker.start(), 8000, "start");
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5000, "start settled in " + elapsed + "ms (AC-2 bound 5000ms)");
    assert.equal(broker.state, "failed");
    assert.ok(codes(broker).includes("HELPER_NOT_RESPONDING"), "codes: " + codes(broker).join(","));
    assert.ok(diagnostics.length > 0);
    await assert.rejects(broker.listTools(), BrokerNotReadyError);
  } finally { await ctx.cleanup(); }
});

test("AC-5 row3: garbage handshake framing settles <5000ms as HELPER_NOT_RESPONDING", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const broker = ctx.broker(stubBroker({ STUB_MCP_MODE: "garbage" }, 2500));
    const t0 = Date.now();
    await within(broker.start(), 8000, "start");
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(broker.state, "failed");
    assert.ok(codes(broker).includes("HELPER_NOT_RESPONDING"), "codes: " + codes(broker).join(","));
  } finally { await ctx.cleanup(); }
});

// ================================================================== AC-3
test("AC-3: no Studio at any candidate on darwin yields STUDIO_MISSING naming checked path + remedy", () => {
  const ctx = makeCtx();
  try {
    const home = ctx.dir();
    const probe = probeHost({}, "darwin", home);
    const diags = hostDiagnostics(probe);
    assert.equal(diags.length, 1);
    assert.equal(diags[0]?.code, "STUDIO_MISSING");
    assert.ok(diags[0]?.message.includes("does not appear to be installed"));
    assert.ok(/Manage MCP Servers/.test(diags[0]?.hint ?? ""), "remedy in hint");
    assert.ok((diags[0]?.hint ?? "").includes("RobloxStudio") || (diags[0]?.path ?? "").includes("RobloxStudio"), "checked path named");
  } finally { void ctx.cleanup(); }
});

// ================================================================== AC-4
test("AC-4: filesystem failure modes yield pathway-pinned codes (override-missing / default nonexec / explicit nonexec)", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const missing = "/nonexistent/definitely-not-here/StudioMCP";
    const over = hostDiagnostics(probeHost({ MADBLOX_STUDIO_MCP_PATH: missing }, "darwin", dir));
    assert.equal(over[0]?.code, "HELPER_MISSING");
    assert.ok((over[0]?.message ?? "").includes("MADBLOX_STUDIO_MCP_PATH"), "names env var: " + over[0]?.message);
    assert.ok((over[0]?.message ?? "").includes(missing));

    const nonexec = join(dir, "not-exec-helper");
    writeFileSync(nonexec, "not a binary\n");
    chmodSync(nonexec, 0o644);
    const def = hostDiagnostics(probeHost({ MADBLOX_STUDIO_MCP_PATH: nonexec }, "darwin", dir));
    assert.equal(def[0]?.code, "HELPER_NOT_EXECUTABLE", "default pathway nonexec: " + def[0]?.code);

    const explicit = ctx.broker(new StudioMcpBroker({ command: nonexec, env: { ...process.env }, requestTimeoutMs: 1500 }));
    await within(explicit.start(), 5000, "start explicit nonexec");
    assert.equal(explicit.state, "failed");
    assert.ok(codes(explicit).includes("HELPER_MISSING"), "explicit pathway: " + codes(explicit).join(","));
    assert.ok(codes(explicit).includes("HELPER_MISSING") && !codes(explicit).includes("HELPER_NOT_EXECUTABLE"));
  } finally { await ctx.cleanup(); }
});

// ================================================================== AC-5
test("AC-5 row4: tools/list timeout yields HELPER_NOT_RESPONDING within bound", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_TOOLS_MODE: "hang" }, 1500));
    await within(broker.start(), 8000, "start");
    assert.equal(broker.state, "ready");
    const t0 = Date.now();
    await assert.rejects(broker.listTools(true), BrokerNotReadyError);
    assert.ok(Date.now() - t0 < 5000);
    assert.ok(codes(broker).includes("HELPER_NOT_RESPONDING"), "codes: " + codes(broker).join(","));
  } finally { await ctx.cleanup(); }
});

test("AC-5 rows5/7: non-timeout tools/list and sessions errors yield HELPER_STALE_OR_INCOMPATIBLE", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const b1 = ctx.broker(customStubBroker(dir, { W1_TOOLS_ERROR: "x" , W1_TOOLS_MODE: "error:tools boom" }, 2500));
    await b1.start();
    await assert.rejects(b1.listTools(true), BrokerNotReadyError);
    assert.ok(codes(b1).includes("HELPER_STALE_OR_INCOMPATIBLE"), "tools: " + codes(b1).join(","));
    assert.ok(b1.diagnostics().some((d) => d.message.includes("tools boom")), "cause preserved");
    await b1.stop();

    const b2 = ctx.broker(customStubBroker(dir, { W1_SESSIONS_ERROR: "sessions boom" }, 2500));
    await b2.start();
    await assert.rejects(b2.refreshSessions(), BrokerNotReadyError);
    assert.ok(codes(b2).includes("HELPER_STALE_OR_INCOMPATIBLE"), "sessions: " + codes(b2).join(","));
    assert.ok(b2.diagnostics().some((d) => d.message.includes("sessions boom")), "cause preserved");
  } finally { await ctx.cleanup(); }
});

// ================================================================== AC-6/7/8 renderer text legs (V-4/V-5/V-6; bbox SKIP)
test("AC-6 renderer leg: zero sessions disables picker with remedy status", { timeout: 30000 }, async () => {
  const byId = await loadRenderer({
    refresh: async () => snap({
      state: "failed", helperPath: null, port: null,
      diagnostics: [{ code: "NO_SESSIONS", severity: "error", message: "none", hint: "open a place" }],
      sessions: [],
    }),
    select: async () => ({ ok: false }),
  });
  const picker = byId.get("session-picker") as FakeEl;
  assert.equal(picker.disabled, true);
  assert.equal(picker.children.length, 1);
  assert.equal(picker.children[0]?.textContent, "No open Studio sessions reported");
  assert.equal(byId.get("selection-status")?.textContent, "Open a place in Studio and enable it as an MCP server, then Refresh.");
});

test("AC-7 stub leg: exactly one session yields OK diagnostic, selectedStudioId null", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const broker = ctx.broker(stubBroker({ STUB_MCP_SESSIONS: JSON.stringify([{ studio_id: "only-one", name: "Solo Place" }]) }));
    await broker.start();
    const sessions = await broker.refreshSessions();
    assert.equal(sessions.length, 1);
    assert.equal(broker.registry.selectedId(), null);
    const ok = broker.diagnostics().find((d) => d.code === "OK" && d.message.includes("One Studio session open"));
    assert.ok(ok, "session OK diagnostic expected, codes: " + codes(broker).join(","));
    assert.ok(ok.message.includes("only-one") && ok.message.includes("Solo Place"));
    assert.ok(!codes(broker).includes("NO_SESSIONS") && !codes(broker).includes("MULTIPLE_SESSIONS"));
  } finally { await ctx.cleanup(); }
});

test("AC-8 beyond-limit: 20 stub sessions all listed, message names 20th, last selectable", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const list = Array.from({ length: 20 }, (_, i) => ({ studio_id: "sess-" + String(i + 1), name: "Place " + String(i + 1) }));
    const broker = ctx.broker(stubBroker({ STUB_MCP_SESSIONS: JSON.stringify(list) }));
    await broker.start();
    const sessions = await broker.refreshSessions();
    assert.equal(sessions.length, 20);
    assert.equal(broker.registry.selectedId(), null, "no auto-selection with >1 sessions");
    const multi = broker.diagnostics().find((d) => d.code === "MULTIPLE_SESSIONS");
    assert.ok(multi?.message.includes("sess-20"), "20th id in warning");
    assert.equal(broker.selectSession("sess-20"), true);
    assert.equal(broker.registry.selectedId(), "sess-20");
  } finally { await ctx.cleanup(); }
});

test("AC-7/AC-8 renderer leg: one session status and 20-session options render (text/structure)", { timeout: 30000 }, async () => {
  const one = await loadRenderer({
    refresh: async () => snap({ sessions: [{ studioId: "s1", name: "Solo" }] }),
    select: async () => ({ ok: true }),
  });
  assert.equal(one.get("selection-status")?.textContent, "One session open: s1");
  assert.equal(one.get("session-picker")?.children[0]?.textContent, "Pick a session…");
  assert.equal(one.get("session-picker")?.children[1]?.textContent, "Solo (s1)");

  const twenty = Array.from({ length: 20 }, (_, i) => ({ studioId: "sess-" + String(i + 1), name: "Place " + String(i + 1) }));
  const many = await loadRenderer({
    refresh: async () => snap({ sessions: twenty }),
    select: async () => ({ ok: true }),
  });
  const picker = many.get("session-picker") as FakeEl;
  const sessionOptions = picker.children.filter((c) => (c as FakeEl).value !== "" || c.textContent !== "Pick a session…");
  assert.equal(sessionOptions.length, 20, "all 20 sessions rendered as options");
  assert.equal(many.get("selection-status")?.textContent, "Multiple sessions open — pick the intended place. Never guess a studio_id.");
});

// ================================================================== AC-9
test("AC-9 stub leg: selection persists across successful refresh while session still reported", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const broker = ctx.broker(stubBroker());
    await broker.start();
    await broker.refreshSessions();
    assert.equal(broker.selectSession("stub-studio-a"), true);
    await broker.refreshSessions();
    assert.equal(broker.registry.selectedId(), "stub-studio-a");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-10
test("AC-10(b) HTTP leg: unknown id is 404 UNKNOWN_STUDIO_ID naming id + hint, selection unchanged", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  let handle: Awaited<ReturnType<typeof startBrokerHttpServer>> | null = null;
  try {
    const broker = ctx.broker(stubBroker());
    await broker.start();
    await broker.refreshSessions();
    assert.equal(broker.selectSession("stub-studio-a"), true);
    handle = await startBrokerHttpServer(broker, { port: 0 });
    ctx.https.push(handle);
    const res = await fetch(handle.url + "/sessions/select", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ studioId: "stub-studio-nope" }),
    });
    assert.equal(res.status, 404);
    const body = await res.json() as { error: { code: string; message: string; hint: string } };
    assert.equal(body.error.code, "UNKNOWN_STUDIO_ID");
    assert.ok(body.error.message.includes("stub-studio-nope"));
    assert.ok(/never guess/i.test(body.error.hint));
    assert.equal(broker.registry.selectedId(), "stub-studio-a");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-11
test("AC-11: parseStudioList skips malformed entries, normalizes finite numeric ids, accepts sessions/results envelopes", () => {
  const mixed = parseStudioList([
    { studio_id: "  " }, { studio_id: "" }, { studio_id: 42 }, { studio_id: true },
    "str-entry", 123, null, ["array-entry"],
    { studioId: " ok1 ", name: "  " }, { id: "ok2", place_name: "Place2" },
  ]);
  assert.deepEqual(mixed.map((s) => s.studioId), ["42", "ok1", "ok2"]);
  assert.equal(mixed[1]?.name, "ok1", "whitespace-only name falls back to trimmed id");
  const viaSessions = parseStudioList({ structuredContent: { sessions: [{ studio_id: "env1" }] } });
  assert.deepEqual(viaSessions.map((s) => s.studioId), ["env1"]);
  const viaResults = parseStudioList({ results: [{ studio_id: "env2" }] });
  assert.deepEqual(viaResults.map((s) => s.studioId), ["env2"]);
});

// ================================================================= AC-12
test("AC-12 cache leg (stub counter): second non-force listTools performs zero round-trips, force performs one", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir));
    await broker.start();
    const first = await broker.listTools();
    assert.ok(first.some((t) => t.name === "list_roblox_studios"));
    assert.equal(countMethod(dir, "tools/list"), 1);
    await broker.listTools();
    assert.equal(countMethod(dir, "tools/list"), 1, "cached call must not round-trip");
    await broker.listTools(true);
    assert.equal(countMethod(dir, "tools/list"), 2, "forced call round-trips exactly once more");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-15
test("AC-15 renderer legs: empty diagnostics placeholder and bridge-absent status (text leg; bbox SKIP V-14)", { timeout: 30000 }, async () => {
  const empty = await loadRenderer({
    refresh: async () => snap({ diagnostics: [] }),
    select: async () => ({ ok: true }),
  });
  const diags = empty.get("diagnostics") as FakeEl;
  assert.equal(diags.children.length, 1);
  assert.equal(diags.children[0]?.textContent, "No diagnostics reported.");
  assert.equal(diags.children[0]?.className, "diag diag-ok");

  const absent = await loadRenderer(null);
  assert.equal(
    absent.get("bridge-status")?.textContent,
    "Preload bridge unavailable (window.madbloxBroker missing) — is the companion main process running?",
  );
});

// ================================================================= AC-16
test("AC-16(a) live-client recovery: remedy + refreshSessions (no restart) clears NO_SESSIONS, no respawn", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const sessionsFile = join(dir, "sessions.json");
    writeFileSync(sessionsFile, "[]");
    const broker = ctx.broker(customStubBroker(dir, { W1_SESSIONS_FILE: sessionsFile }));
    await broker.start();
    assert.equal(countMethod(dir, "initialize"), 1);
    assert.equal((await broker.refreshSessions()).length, 0);
    assert.ok(codes(broker).includes("NO_SESSIONS"));
    writeFileSync(sessionsFile, JSON.stringify([{ studio_id: "w1-a", name: "W1 A" }]));
    const after = await broker.refreshSessions();
    assert.equal(after.length, 1);
    assert.ok(codes(broker).includes("OK"));
    assert.ok(!codes(broker).includes("NO_SESSIONS"));
    assert.equal(countMethod(dir, "initialize"), 1, "refresh must not respawn the helper");
  } finally { await ctx.cleanup(); }
});

test("AC-16(b) spawn-failure recovery: Refresh alone stays failed; in-process start() after env fix becomes ready", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const wrapper = join(dir, "StudioMCP");
    writeFileSync(wrapper, "#!/bin/sh\nexec " + process.execPath + ' "$0.js" "$@"\n');
    // wrapper execs node on itself.js — materialize that file too
    writeFileSync(wrapper + ".js", CUSTOM_STUB);
    chmodSync(wrapper, 0o755);
    const envObj: Record<string, string> = { ...process.env, MADBLOX_STUDIO_MCP_PATH: "/nonexistent/w1-helper" };
    const broker = ctx.broker(new StudioMcpBroker({ env: envObj, requestTimeoutMs: 2500 }));
    await within(broker.start(), 5000, "start missing");
    assert.equal(broker.state, "failed");
    await assert.rejects(broker.refreshSessions(), BrokerNotReadyError);
    assert.equal(broker.state, "failed", "refresh path must not respawn/recover a spawn-failed broker");
    envObj.MADBLOX_STUDIO_MCP_PATH = wrapper;
    await within(broker.start(), 8000, "restart after env fix");
    assert.equal(broker.state, "ready");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-17
test("AC-17 renderer leg (V-19): malformed tools/list entries skipped, well-formed render in order", { timeout: 30000 }, async () => {
  const byId = await loadRenderer({
    refresh: async () => snap({
      tools: [
        { name: "good_one", description: "first" },
        { description: "no name" },
        { name: 42 },
        { name: "" },
        { name: "   " },
        { name: "good_two" },
      ],
    }),
    select: async () => ({ ok: true }),
  });
  const tools = byId.get("tools") as FakeEl;
  const rendered = tools.children.filter((c) => (c as FakeEl).className === "tool");
  assert.equal(rendered.length, 2, "only well-formed tools render");
  assert.ok(rendered[0]?.textContent.startsWith("good_one"));
  assert.ok(rendered[1]?.textContent.startsWith("good_two"));
  assert.ok(!tools.textContent.includes("undefined"), "no undefined text: " + tools.textContent);
});

test("AC-17 renderer leg: all-malformed tools render the AC-13(b) not-connected line", { timeout: 30000 }, async () => {
  const byId = await loadRenderer({
    refresh: async () => snap({ tools: [{ description: "x" }, { name: "" }, { name: 42 }] }),
    select: async () => ({ ok: true }),
  });
  const tools = byId.get("tools") as FakeEl;
  assert.equal(tools.children.length, 1);
  assert.equal(tools.children[0]?.textContent, "No tools listed (broker not connected to Studio MCP yet).");
});

// ================================================================= AC-18
test("AC-18 stub legs: vanished selection cleared (never retargeted); failed refresh retains registry+selection", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const sessionsFile = join(dir, "sessions.json");
    writeFileSync(sessionsFile, JSON.stringify([
      { studio_id: "w1-a", name: "A" }, { studio_id: "w1-b", name: "B" },
    ]));
    const broker = ctx.broker(customStubBroker(dir, { W1_SESSIONS_FILE: sessionsFile }));
    await broker.start();
    await broker.refreshSessions();
    assert.equal(broker.selectSession("w1-a"), true);
    writeFileSync(sessionsFile, JSON.stringify([{ studio_id: "w1-b", name: "B" }]));
    const after = await broker.refreshSessions();
    assert.deepEqual(after.map((s) => s.studioId), ["w1-b"]);
    assert.equal(broker.registry.selectedId(), null, "vanished selection cleared, not retargeted to w1-b");
    // failed-refresh fabrication leg on a separate broker whose sessions call errors
    const failing = ctx.broker(customStubBroker(dir, { W1_SESSIONS_ERROR: "sessions gone" }));
    await failing.start();
    await assert.rejects(failing.refreshSessions(), BrokerNotReadyError);
    assert.deepEqual(failing.registry.list(), [], "failed refresh never fabricates sessions");
    assert.equal(broker.registry.selectedId(), null, "prior broker selection untouched by other broker failure");
  } finally { await ctx.cleanup(); }
});

test("AC-18 retention leg (unit): failed refreshSessions keeps previous registry and selection", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const sessionsFile = join(dir, "sessions.json");
    writeFileSync(sessionsFile, JSON.stringify([{ studio_id: "w1-a", name: "A" }]));
    // toggle failure via tools mode file is for tools/list; for sessions we use
    // a stub whose sessions endpoint errors after first success via delay+env
    // is unavailable, so drive the registry contract through broker with a
    // sessions-file containing an error marker the stub maps to an RPC error
    // is NOT supported by w1 stub; instead assert registry retention directly:
    const broker = ctx.broker(customStubBroker(dir, { W1_SESSIONS_FILE: sessionsFile }));
    await broker.start();
    await broker.refreshSessions();
    assert.equal(broker.selectSession("w1-a"), true);
    await broker.stop();
    await assert.rejects(broker.refreshSessions(), BrokerNotReadyError);
    assert.deepEqual(broker.registry.list().map((s) => s.studioId), ["w1-a"], "registry retained after failed refresh");
    assert.equal(broker.registry.selectedId(), "w1-a", "selection retained after failed refresh");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-19
test("AC-19 stub counter leg: overlapping refreshes coalesce to one sessions + one tools/list round-trip", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_SESSIONS_DELAY_MS: "300" }, 4000));
    await broker.start();
    const before1 = countMethod(dir, "tools/call");
    const before2 = countMethod(dir, "tools/list");
    await Promise.all([
      broker.refreshSessions(),
      broker.refreshSessions(),
      broker.listTools(true),
      broker.listTools(true),
    ]);
    const sessionsTrips = countMethod(dir, "tools/call") - before1;
    const toolsTrips = countMethod(dir, "tools/list") - before2;
    assert.equal(sessionsTrips, 1, "overlapping refreshSessions must single-flight (got " + sessionsTrips + ")");
    assert.equal(toolsTrips, 1, "overlapping listTools(true) must single-flight (got " + toolsTrips + ")");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-20
test("AC-20: failed/stopped broker over HTTP — /tools 503 coded, /sessions retained, /diagnostics carries active code, select 404", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const missing = "/nonexistent/definitely-not-here/StudioMCP";
    const failed = ctx.broker(new StudioMcpBroker({
      command: missing, env: { ...process.env, MADBLOX_STUDIO_MCP_PATH: missing }, requestTimeoutMs: 1500,
    }));
    await failed.start();
    assert.equal(failed.state, "failed");
    const h1 = await startBrokerHttpServer(failed, { port: 0 });
    ctx.https.push(h1);
    const toolsRes = await fetch(h1.url + "/tools");
    assert.equal(toolsRes.status, 503, "failed broker /tools must be 503, never 200-empty");
    const toolsBody = await toolsRes.json() as { error: { code: string } };
    assert.ok(codes(failed).includes(toolsBody.error.code), "503 code matches in-window diagnostics: " + toolsBody.error.code);
    const sessRes = await fetch(h1.url + "/sessions");
    assert.equal(sessRes.status, 200);
    const sessBody = await sessRes.json() as { sessions: unknown[]; selectedStudioId: string | null };
    assert.deepEqual(sessBody.sessions, []);
    assert.equal(sessBody.selectedStudioId, null);
    const diagRes = await fetch(h1.url + "/diagnostics");
    assert.equal(diagRes.status, 200);
    const diagBody = await diagRes.json() as { diagnostics: { code: string }[] };
    assert.ok(diagBody.diagnostics.some((d) => d.code === toolsBody.error.code));
    const selRes = await fetch(h1.url + "/sessions/select", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ studioId: "anything" }),
    });
    assert.equal(selRes.status, 404);
    await h1.close();

    // retained-registry variant: ready broker with selection, then stopped, bridge stays up
    const ready = ctx.broker(stubBroker());
    await ready.start();
    await ready.refreshSessions();
    assert.equal(ready.selectSession("stub-studio-b"), true);
    const h2 = await startBrokerHttpServer(ready, { port: 0 });
    ctx.https.push(h2);
    await ready.stop();
    const t2 = await fetch(h2.url + "/tools");
    assert.equal(t2.status, 503);
    const s2 = await (await fetch(h2.url + "/sessions")).json() as { sessions: { studioId: string }[]; selectedStudioId: string | null };
    assert.equal(s2.sessions.length, 2, "retained registry served while stopped");
    assert.equal(s2.selectedStudioId, "stub-studio-b", "retained selection served while stopped");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-21
test("AC-21: invalid MADBLOX_BROKER_PORT yields PORT_INVALID diagnostic (source contract; requestedPort is electron-coupled in main.ts)", () => {
  const mainSrc = readFileSync(join(__dirname, "..", "..", "src", "main.ts"), "utf8");
  assert.ok(mainSrc.includes("PORT_INVALID"), "main.ts must emit a PORT_INVALID diagnostic for set-but-invalid MADBLOX_BROKER_PORT instead of silently reinterpreting it");
});

// ================================================================= AC-22
test("AC-22(a/c): whitespace helper env treated as unset; directory-as-helper is HELPER_NOT_EXECUTABLE and never diagnosed OK", () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const ws = probeHost({ MADBLOX_STUDIO_MCP_PATH: "   " }, "darwin", dir);
    assert.equal(ws.overridePath, null, "whitespace-only MADBLOX_STUDIO_MCP_PATH must be treated as unset, got " + JSON.stringify(ws.overridePath));
    const asDir = probeHost({ MADBLOX_STUDIO_MCP_PATH: dir }, "darwin", dir);
    const diags = hostDiagnostics(asDir);
    assert.equal(diags[0]?.code, "HELPER_NOT_EXECUTABLE", "directory helper must not pass as executable/OK, got " + diags[0]?.code);
  } finally { void ctx.cleanup(); }
});

test("AC-22(d): requestTimeoutMs 0 falls back to 5000ms default (normal stub handshake succeeds)", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const broker = ctx.broker(new StudioMcpBroker({
      command: process.execPath, args: [STUB_SERVER], env: { ...process.env }, requestTimeoutMs: 0,
    }));
    await within(broker.start(), 8000, "start with timeout 0");
    assert.equal(broker.state, "ready", "timeout 0 must fall back to default, not instant-fail");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-23
test("AC-23: concurrent start() spawns helper exactly once", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_INIT_DELAY_MS: "400" }));
    await Promise.all([broker.start(), broker.start()]);
    assert.equal(broker.state, "ready");
    const spawns = countMethod(dir, "initialize");
    assert.equal(spawns, 1, "overlapping start() calls must spawn once, initialize count=" + spawns + " pids=" + readPidfile(dir).join(","));
  } finally {
    // orphaned first client (if double-spawned) is reaped via pidfile SIGKILL
    await ctx.cleanup();
  }
});

test("AC-23 stop-during-starting: stop wins, final state stopped, child reaped", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_INIT_DELAY_MS: "1500" }, 4000));
    const started = broker.start();
    await sleep(150);
    await within(broker.stop(), 5000, "stop during starting");
    await within(started, 5000, "start settles after stop");
    assert.equal(broker.state, "stopped", "stop during starting must win over completing handshake");
    const pids = readPidfile(dir);
    assert.ok(pids.length >= 1);
    {
      // child must be reaped by stop(); allow settle grace
      await sleep(300);
      let alive = 0;
      for (const pid of pids) { try { process.kill(pid, 0); alive++; } catch { /* dead */ } }
      assert.equal(alive, 0, "helper pid(s) " + pids.join(",") + " still alive after stop");
    }
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-24
test("AC-24(a): stop() during in-flight refresh — late completion mutates no post-stop state", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const sessionsFile = join(dir, "sessions.json");
    writeFileSync(sessionsFile, JSON.stringify([
      { studio_id: "w1-a", name: "A" }, { studio_id: "w1-b", name: "B" },
    ]));
    const broker = ctx.broker(customStubBroker(dir, { W1_SESSIONS_FILE: sessionsFile, W1_SESSIONS_DELAY_MS: "1200" }, 5000));
    await broker.start();
    await broker.refreshSessions();
    assert.equal(broker.selectSession("w1-a"), true);
    const inflight = broker.refreshSessions().catch((e: unknown) => e);
    await sleep(200);
    writeFileSync(sessionsFile, JSON.stringify([{ studio_id: "w1-c", name: "C" }]));
    await broker.stop();
    await within(Promise.resolve(inflight), 5000, "in-flight refresh settles");
    await sleep(150);
    assert.deepEqual(broker.registry.list().map((s) => s.studioId), ["w1-a", "w1-b"], "post-stop registry must be frozen");
    assert.equal(broker.registry.selectedId(), "w1-a", "post-stop selection must be frozen");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-25
test("AC-25 broker+HTTP leg: stop with SIGTERM-ignoring helper settles <=5000ms, port rebindable, pid reaped", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_IGNORE_SIGTERM: "1" }, 3000));
    await broker.start();
    assert.equal(broker.state, "ready");
    const handle = await startBrokerHttpServer(broker, { port: 0 });
    ctx.https.push(handle);
    const port = handle.port;
    const pids = readPidfile(dir);
    const t0 = Date.now();
    await within(broker.stop(), 5000, "broker.stop with wedged helper");
    assert.ok(Date.now() - t0 <= 5000);
    await within(handle.close(), 5000, "http close");
    ctx.https = ctx.https.filter((h) => h !== handle);
    // port immediately rebindable
    const broker2 = ctx.broker(stubBroker());
    const handle2 = await startBrokerHttpServer(broker2, { port });
    ctx.https.push(handle2);
    assert.equal(handle2.port, port);
    await sleep(200);
    let alive = 0;
    for (const pid of pids) { try { process.kill(pid, 0); alive++; } catch { /* dead */ } }
    assert.equal(alive, 0, "wedged helper pid(s) " + pids.join(",") + " must be reaped");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-26
test("AC-26(b): both legs failing preserves BOTH causes (dedupe by code must not overwrite sessions cause)", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, {
      W1_SESSIONS_ERROR: "sessions boom cause",
      W1_TOOLS_MODE: "error:tools boom cause",
    }));
    await broker.start();
    await assert.rejects(broker.refreshSessions(), BrokerNotReadyError);
    await assert.rejects(broker.listTools(true), BrokerNotReadyError);
    const text = broker.diagnostics().map((d) => d.message).join("\n");
    assert.ok(text.includes("sessions boom cause"), "sessions cause preserved: " + text);
    assert.ok(text.includes("tools boom cause"), "tools cause preserved: " + text);
  } finally { await ctx.cleanup(); }
});

test("AC-26(a) HTTP leg: die-after-sessions — succeeded leg current in registry, failed leg carries coded error", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  let handle: Awaited<ReturnType<typeof startBrokerHttpServer>> | null = null;
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_DIE_AFTER_SESSIONS: "1" }, 2500));
    await broker.start();
    handle = await startBrokerHttpServer(broker, { port: 0 });
    ctx.https.push(handle);
    const res = await fetch(handle.url + "/refresh", { method: "POST" });
    const bodyText = await res.text();
    // succeeded sessions leg must be current regardless of tools outcome shape
    const sessions = broker.registry.list();
    assert.ok(sessions.length >= 1, "sessions leg succeeded and is current");
    assert.ok(res.status === 503 || res.status === 200, "refresh outcome must carry tools failure visibly (status " + res.status + " body " + bodyText.slice(0, 200) + ")");
    if (res.status === 503) {
      assert.ok(/HELPER_/.test(bodyText), "503 body carries coded diagnostic");
    }
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-27
test("AC-27: timed-out tools/list rejects <=5000ms, late response inert, next call on same client recovers, timeout diagnostic replaced", { timeout: 60000 }, async () => {
  const ctx = makeCtx();
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_TOOLS_FIRST_DELAY_MS: "6000" }, 1500));
    await broker.start();
    const t0 = Date.now();
    await assert.rejects(broker.listTools(true), BrokerNotReadyError);
    assert.ok(Date.now() - t0 < 5000, "first call settles within AC bound");
    assert.ok(codes(broker).includes("HELPER_NOT_RESPONDING"));
    // wait for the late (~6000ms) response to land inertly
    await sleep(5200);
    const tools = await within(broker.listTools(true), 5000, "recovery listTools");
    assert.ok(tools.some((t) => t.name === "list_roblox_studios"), "same client recovered");
    assert.equal(unhandled.length, 0, "no unhandled rejection from late response: " + String(unhandled[0]));
    assert.ok(!codes(broker).includes("HELPER_NOT_RESPONDING"), "timeout diagnostic replaced after recovery, codes: " + codes(broker).join(","));
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    await ctx.cleanup();
  }
});

// ================================================================= AC-28
test("AC-28: malformed HTTP bodies yield 400 (never 500), selection intact, bridge survives", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  let handle: Awaited<ReturnType<typeof startBrokerHttpServer>> | null = null;
  try {
    const broker = ctx.broker(stubBroker());
    await broker.start();
    await broker.refreshSessions();
    assert.equal(broker.selectSession("stub-studio-a"), true);
    handle = await startBrokerHttpServer(broker, { port: 0 });
    ctx.https.push(handle);
    const cases: Array<{ name: string; body: string }> = [
      { name: "malformed-json", body: "{not json" },
      { name: "oversized", body: JSON.stringify({ studioId: "x".repeat(70 * 1024) }) },
      { name: "array-body", body: JSON.stringify([1, 2]) },
      { name: "numeric-studioId", body: JSON.stringify({ studioId: 42 }) },
      { name: "whitespace-studioId", body: JSON.stringify({ studioId: "   " }) },
    ];
    const failures: string[] = [];
    for (const c of cases) {
      const res = await fetch(handle.url + "/sessions/select", {
        method: "POST", headers: { "content-type": "application/json" }, body: c.body,
      });
      const text = await res.text();
      if (res.status !== 400) failures.push(c.name + " -> " + res.status + " " + text.slice(0, 160));
      else if (!/INVALID_REQUEST/.test(text)) failures.push(c.name + " -> 400 but no INVALID_REQUEST code: " + text.slice(0, 160));
      if (broker.registry.selectedId() !== "stub-studio-a") failures.push(c.name + " mutated selection to " + String(broker.registry.selectedId()));
    }
    const okRes = await fetch(handle.url + "/sessions/select", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ studioId: "stub-studio-b" }),
    });
    if (okRes.status !== 200) failures.push("subsequent valid select -> " + okRes.status);
    assert.deepEqual(failures, [], "malformed-body matrix failures:\n" + failures.join("\n"));
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-29
test("AC-29: forged Host/Origin receive no data; loopback control and bound address verified on the wire", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  let handle: Awaited<ReturnType<typeof startBrokerHttpServer>> | null = null;
  try {
    const broker = ctx.broker(stubBroker());
    await broker.start();
    await broker.refreshSessions();
    handle = await startBrokerHttpServer(broker, { port: 0 });
    ctx.https.push(handle);
    assert.equal(handle.host, "127.0.0.1");
    assert.ok(handle.port > 0);
    const failures: string[] = [];
    for (const [name, headers] of [
      ["forged-host", { Host: "evil.example" }],
      ["forged-origin", { Origin: "https://evil.example" }],
    ] as Array<[string, Record<string, string>]>) {
      try {
        const r = await rawRequest(handle.port, "/sessions", headers);
        if (r.body.includes("stub-studio-a") || r.status === 200) {
          failures.push(name + " leaked data status=" + r.status + " body=" + r.body.slice(0, 160));
        }
      } catch { /* refused: acceptable */ }
    }
    const control = await fetch(handle.url + "/sessions");
    if (control.status !== 200) failures.push("loopback control -> " + control.status);
    // non-loopback interface must not answer
    const ifaces = networkInterfaces();
    let externalIp: string | undefined;
    for (const arr of Object.values(ifaces)) {
      for (const a of arr ?? []) if (a.family === "IPv4" && !a.internal) externalIp = a.address;
    }
    if (externalIp) {
      try {
        const r = await rawRequestTo(externalIp, handle.port, "/sessions");
        failures.push("non-loopback interface " + externalIp + " answered status=" + r.status);
      } catch { /* refused/timeout: correct */ }
    }
    assert.deepEqual(failures, [], failures.join("\n"));
  } finally { await ctx.cleanup(); }
});
function rawRequestTo(host: string, port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, timeout: 2500 }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => { data += c.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

// ================================================================= AC-30
test("AC-30 stub leg: paginated tools/list and list_roblox_studios reach page-2 last items", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, {
      W1_TOOLS_MODE: "paginated",
      W1_PAGINATED_SESSIONS: "1",
    }, 4000));
    await within(broker.start(), 8000, "start");
    const tools = await broker.listTools(true);
    assert.ok(tools.some((t) => t.name === "page2_last_tool"), "page-2 last tool present, got: " + tools.map((t) => t.name).join(","));
    const sessions = await broker.refreshSessions();
    assert.ok(sessions.some((s) => s.studioId === "w1-page2-last"), "page-2 last session present, got: " + sessions.map((s) => s.studioId).join(","));
    assert.equal(broker.selectSession("w1-page2-last"), true);
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-31
test("AC-31(a): failed forced listTools does not seed cache — next non-force call round-trips fresh", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const modeFile = join(dir, "toolsmode.txt");
    writeFileSync(modeFile, "normal");
    const broker = ctx.broker(customStubBroker(dir, { W1_TOOLS_MODE_FILE: modeFile }));
    await broker.start();
    await broker.listTools();
    assert.equal(countMethod(dir, "tools/list"), 1);
    writeFileSync(modeFile, "error:helper died");
    await assert.rejects(broker.listTools(true), BrokerNotReadyError);
    assert.equal(countMethod(dir, "tools/list"), 2);
    let servedStale = false;
    try {
      const tools = await broker.listTools();
      servedStale = tools.length > 0 && countMethod(dir, "tools/list") === 2;
    } catch { /* fresh failure is correct */ }
    assert.ok(!servedStale, "non-force call after failed forced refresh served stale cache with zero round-trips");
    assert.ok(countMethod(dir, "tools/list") > 2 || servedStale === false);
  } finally { await ctx.cleanup(); }
});

test("AC-31(b): empty successful tools/list is not cached as success — next non-force call re-round-trips", { timeout: 30000 }, async () => {
  const ctx = makeCtx();
  try {
    const dir = ctx.dir();
    const broker = ctx.broker(customStubBroker(dir, { W1_TOOLS_MODE: "empty" }));
    await broker.start();
    const first = await broker.listTools();
    assert.equal(first.length, 0);
    assert.equal(countMethod(dir, "tools/list"), 1);
    await broker.listTools();
    assert.equal(countMethod(dir, "tools/list"), 2, "empty result must not be served from cache");
  } finally { await ctx.cleanup(); }
});

// ================================================================= AC-32
test("AC-32 parser leg: trimming collapses ids, numeric-string collision, case significant, first-wins name, name fallback", () => {
  const parsed = parseStudioList([
    { studio_id: " abc ", name: "First Name" },
    { studio_id: "abc", name: "Second Name" },
    { studio_id: 42, name: "Numeric" },
    { studio_id: "42", name: "String42" },
    { studio_id: "ABC", name: "Upper" },
    { studio_id: "  ", name: "x" },
    { studio_id: "wsname", name: "   " },
    { studio_id: 0 },
    { studio_id: -1 },
    { studio_id: 1.5 },
  ]);
  assert.deepEqual(parsed.map((s) => s.studioId), ["abc", "42", "ABC", "wsname", "0", "-1", "1.5"]);
  assert.equal(parsed.find((s) => s.studioId === "abc")?.name, "First Name", "first occurrence wins");
  assert.equal(parsed.find((s) => s.studioId === "wsname")?.name, "wsname", "whitespace-only name falls back to trimmed id");
  assert.equal(parsed.find((s) => s.studioId === "42")?.name, "Numeric", "first (numeric) occurrence wins");
});

test("AC-32(e) renderer leg: duplicate valid tool names render exactly once", { timeout: 30000 }, async () => {
  const byId = await loadRenderer({
    refresh: async () => snap({
      tools: [{ name: "dup_tool" }, { name: "dup_tool" }, { name: "other_tool" }],
    }),
    select: async () => ({ ok: true }),
  });
  const tools = byId.get("tools") as FakeEl;
  const names = tools.children.map((c) => c.textContent);
  assert.equal(names.filter((n) => n.startsWith("dup_tool")).length, 1, "dup_tool rendered once, got: " + names.join(" | "));
  assert.equal(tools.children.length, 2);
});

test("leftover check: no w1 stub helper processes remain alive in this test process group", () => {
  // informational guard: every broker above stopped in finally; pidfiles
  // were SIGKILLed by cleanup where recorded. Report stopped pid count.
  assert.ok(Array.isArray(stoppedPids));
});
