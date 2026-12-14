import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { parseBrokerTimeoutMs, StudioMcpBroker } from "../src/broker";
import { parseCommandLine } from "../src/commandLine";
import { hostDiagnostics, probeHost } from "../src/diagnostics";
import { startBrokerHttpServer } from "../src/httpServer";
import { parseStudioListDetailed } from "../src/sessions";

/**
 * Wave 1 BF-BSEA regressions (BSEA-1..13). Headless/fake-DOM/raw-HTTP legs
 * run for real; Electron GUI bbox/computed-style rendering is
 * GUI-UNVERIFIED (fake-DOM legs only, flagged in .wave/bf-BSEA.md).
 */

const CLI_JS = join(__dirname, "../src/cli.js");
const APP_JS = join(__dirname, "../../renderer/app.js");

const STUB = `
const { createInterface } = require("node:readline");
const mode = process.env.BFB_MODE || "ok";
let sessionCalls = 0;
let toolCalls = 0;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
function result(id, r) { send({ jsonrpc: "2.0", id, result: r }); }
function fail(id, msg) { send({ jsonrpc: "2.0", id, error: { code: -32603, message: msg } }); }
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  const id = req.id ?? null;
  if (String(req.method || "").startsWith("notifications/")) return;
  if (req.method === "initialize") {
    return result(id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "bfb-stub", version: "0.0.1" } });
  }
  if (req.method === "ping") return result(id, {});
  if (req.method === "tools/list") {
    toolCalls += 1;
    if (mode === "stderr-tools-error" && toolCalls > 1) {
      process.stderr.write("place closed/locked BFBSTDERR\\n");
      setTimeout(() => fail(id, "tools boom BFB"), 150);
      return;
    }
    if (mode === "die-after-tools" && toolCalls > 1) {
      process.exit(3);
    }
    result(id, { tools: [
      { name: "list_roblox_studios", description: "list", inputSchema: { type: "object", properties: {} } },
      { name: "multi_edit", description: "edit", inputSchema: { type: "object", properties: {} } },
    ] });
    if (mode === "die-after-tools" && toolCalls === 1) {
      setTimeout(() => process.exit(3), 80);
    }
    return;
  }
  if (req.method === "tools/call") {
    const name = req.params && req.params.name;
    if (name === "list_roblox_studios") {
      sessionCalls += 1;
      if (mode === "sessions-error-second" && sessionCalls > 1) {
        return result(id, { isError: true, content: [{ type: "text", text: "Studio exploded BFB" }] });
      }
      if (mode === "sessions-partial-second" && sessionCalls > 1) {
        return result(id, { content: [{ type: "text", text: JSON.stringify([{ studio_id: "mini-a", name: "Mini A" }, { name: "orphan BFB" }]) }] });
      }
      return result(id, { content: [{ type: "text", text: JSON.stringify([{ studio_id: "mini-a", name: "Mini A" }]) }] });
    }
    return result(id, { content: [{ type: "text", text: "{}" }] });
  }
  return fail(id, "unknown method");
});
`;

function makeStubDir(mode = "ok"): { dir: string; stubPath: string; broker: StudioMcpBroker } {
  const dir = mkdtempSync(join(tmpdir(), "bfbsea-"));
  const stubPath = join(dir, "stub.js");
  writeFileSync(stubPath, STUB);
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [stubPath],
    env: { ...process.env, BFB_MODE: mode },
    requestTimeoutMs: 3000,
  });
  return { dir, stubPath, broker };
}

// ---------- BSEA-1 / BSEA-2: session payload truthfulness ----------

test("BSEA-1: isError/prose/string payloads are errors, never genuine empty", () => {
  const exploded = parseStudioListDetailed({
    isError: true,
    content: [{ type: "text", text: "Studio exploded" }],
  });
  assert.equal(exploded.isError, true);
  assert.ok(exploded.parseError?.includes("Studio exploded"), exploded.parseError ?? "");
  assert.deepEqual(exploded.sessions, []);

  const errorWithJson = parseStudioListDetailed({
    isError: true,
    content: [{ type: "text", text: '[{"studio_id":"x"}]' }],
  });
  assert.ok(errorWithJson.parseError?.includes("isError"), errorWithJson.parseError ?? "");

  const prose = parseStudioListDetailed({
    content: [{ type: "text", text: "Studio exploded" }],
  });
  assert.ok(prose.parseError?.includes("unreadable"), prose.parseError ?? "");

  const stringItems = parseStudioListDetailed({ content: ["Studio exploded"] });
  assert.ok(stringItems.parseError?.includes("unreadable"), stringItems.parseError ?? "");

  assert.equal(parseStudioListDetailed({ content: [{ type: "text", text: "[]" }] }).parseError, null);
  assert.equal(parseStudioListDetailed([]).parseError, null);
  assert.ok(parseStudioListDetailed(null).parseError?.includes("unreadable"));
});

test("BSEA-1: broker keeps registry + selection on isError refresh (never NO_SESSIONS)", async () => {
  const { dir, broker } = makeStubDir("sessions-error-second");
  try {
    await broker.start();
    assert.equal(broker.state, "ready");
    await broker.refreshSessions();
    assert.equal(broker.selectSession("mini-a"), true);
    await assert.rejects(broker.refreshSessions(), /Studio exploded BFB/);
    assert.deepEqual(broker.registry.list().map((s) => s.studioId), ["mini-a"]);
    assert.equal(broker.registry.selectedId(), "mini-a");
    const codes = broker.diagnostics().map((d) => d.code);
    assert.ok(codes.includes("SESSION_LIST_PARSE_FAILED"), codes.join(","));
    assert.ok(!codes.includes("NO_SESSIONS"), codes.join(","));
  } finally {
    await broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BSEA-2/TEET-1: dropped candidates counted; partial drop refresh succeeds, whole-payload still parse-fails", async () => {
  const partial = parseStudioListDetailed([
    { studio_id: "1", name: "One" },
    { name: "orphan" },
    { foo: 1 },
    "stray",
  ]);
  assert.equal(partial.sessions.length, 1);
  assert.equal(partial.droppedCount, 3);
  assert.equal(partial.parseError, null);

  const dup = parseStudioListDetailed({
    structuredContent: { sessions: [{ studio_id: "1" }] },
    content: [{ type: "text", text: '[{"studio_id":"1"}]' }],
  });
  assert.equal(dup.sessions.length, 1);
  assert.equal(dup.droppedCount, 0);
  assert.equal(dup.parseError, null);

  const whole = parseStudioListDetailed([{ name: "orphan" }, { foo: 1 }]);
  assert.deepEqual(whole.sessions, []);
  assert.equal(whole.droppedCount, 2);
  assert.ok(whole.parseError?.includes("dropped all 2"), whole.parseError ?? "");

  const { dir, broker } = makeStubDir("sessions-partial-second");
  try {
    await broker.start();
    await broker.refreshSessions();
    const sessions = await broker.refreshSessions();
    assert.deepEqual(sessions.map((s) => s.studioId), ["mini-a"]);
    assert.deepEqual(broker.registry.list().map((s) => s.studioId), ["mini-a"]);
    const diags = broker.diagnostics();
    const dropped = diags.find((d) => d.code === "SESSION_LIST_ENTRIES_DROPPED");
    assert.ok(dropped, diags.map((d) => d.code).join(","));
    assert.equal(dropped.severity, "warn");
    assert.ok(dropped.message.includes("dropped 1"), dropped.message);
    assert.ok(!diags.some((d) => d.code === "SESSION_LIST_PARSE_FAILED"), diags.map((d) => d.code).join(","));
  } finally {
    await broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- BSEA-3: idle death leaves ready ----------

test("BSEA-3: helper death after idle -> failed state, cache not served as live", async () => {
  const { dir, broker } = makeStubDir("die-after-tools");
  try {
    await broker.start();
    const first = await broker.listTools();
    assert.ok(first.length > 0);
    await new Promise((r) => setTimeout(r, 400));
    await assert.rejects(broker.listTools(true));
    assert.equal(broker.state, "failed");
    await assert.rejects(broker.listTools(), /HELPER_|connection closed/i);
    assert.ok(broker.diagnostics().some((d) => d.code === "HELPER_NOT_RESPONDING"));
  } finally {
    await broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- BSEA-5: huge timeouts ----------

test("BSEA-5: >2^31-1/non-finite timeouts fall back loudly at every boundary", async () => {
  for (const raw of ["3000000000", "2147483648", "Infinity", "1e400"]) {
    const parsed = parseBrokerTimeoutMs(raw);
    assert.equal(parsed.timeoutMs, undefined, raw);
    assert.equal(parsed.diagnostic?.code, "BROKER_TIMEOUT_INVALID", raw);
    assert.ok(parsed.diagnostic?.message.includes("5000"), raw);
  }
  assert.deepEqual(parseBrokerTimeoutMs("2147483647"), { timeoutMs: 2147483647, diagnostic: null });

  const broker = new StudioMcpBroker({ requestTimeoutMs: 3000000000 });
  assert.equal(broker.timeoutDiagnostic?.code, "BROKER_TIMEOUT_INVALID");
  assert.ok(broker.diagnostics().some((d) => d.code === "BROKER_TIMEOUT_INVALID"));

  const gate = new ApprovalGate({ mode: "approve_edits", timeoutMs: Number.POSITIVE_INFINITY });
  assert.equal(gate.timeoutDiagnostic?.code, "APPROVAL_TIMEOUT_INVALID");

  const dir = mkdtempSync(join(tmpdir(), "bfbsea-http-"));
  const plain = new StudioMcpBroker({ command: "/nonexistent/StudioMCP" });
  const handle = await startBrokerHttpServer(plain, { port: 0, bodyTimeoutMs: 3000000000 });
  try {
    assert.equal(handle.bodyTimeoutDiagnostic?.code, "BODY_TIMEOUT_INVALID");
    const body = (await (await fetch(`${handle.url}/diagnostics`)).json()) as {
      diagnostics: Array<{ code: string }>;
    };
    assert.ok(body.diagnostics.some((d) => d.code === "BODY_TIMEOUT_INVALID"));
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- BSEA-4 / BSEA-13: health + persistent server error ----------

test("BSEA-4: /health ok reflects broker state", async () => {
  const stopped = new StudioMcpBroker({ command: "/nonexistent/StudioMCP" });
  const h1 = await startBrokerHttpServer(stopped, { port: 0 });
  try {
    const res = await fetch(`${h1.url}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; state: string; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.state, "stopped");
    assert.equal(body.code, "BROKER_STOPPED");
  } finally {
    await h1.close();
  }

  const { dir, broker } = makeStubDir("ok");
  try {
    await broker.start();
    const h2 = await startBrokerHttpServer(broker, { port: 0 });
    try {
      const body = (await (await fetch(`${h2.url}/health`)).json()) as { ok: boolean; code: string };
      assert.equal(body.ok, true);
      assert.equal(body.code, "OK");
    } finally {
      await h2.close();
    }
  } finally {
    await broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BSEA-13: post-listen server error is recorded, server keeps answering", async () => {
  const broker = new StudioMcpBroker({ command: "/nonexistent/StudioMCP" });
  const handle = await startBrokerHttpServer(broker, { port: 0 });
  try {
    const err = new Error("accept boom BFB") as Error & { code?: string };
    err.code = "EFBTEST";
    handle.server.emit("error", err);
    assert.equal(handle.serverDiagnostic()?.code, "HTTP_SERVER_ERROR");
    const diags = (await (await fetch(`${handle.url}/diagnostics`)).json()) as {
      diagnostics: Array<{ code: string; message: string }>;
    };
    assert.ok(
      diags.diagnostics.some((d) => d.code === "HTTP_SERVER_ERROR" && d.message.includes("accept boom BFB")),
      JSON.stringify(diags.diagnostics),
    );
    const health = await fetch(`${handle.url}/health`);
    assert.equal(health.status, 200);
  } finally {
    await handle.close();
  }
});

// ---------- BSEA-6 (gate leg): serialized prompts ----------

test("BSEA-6: gate serializes concurrent approval prompts FIFO", async () => {
  let calls = 0;
  const resolvers: Array<(v: boolean) => void> = [];
  const gate = new ApprovalGate({
    mode: "approve_edits",
    timeoutMs: 5000,
    approve: () => {
      calls += 1;
      return new Promise<boolean>((resolve) => resolvers.push(resolve));
    },
  });
  const first = gate.decide("multi_edit", {});
  const second = gate.decide("multi_edit", {});
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1, "second prompt must not be outstanding yet");
  resolvers[0]?.(true);
  const d1 = await first;
  assert.equal(d1.allowed, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 2, "second prompt starts after the first resolves");
  resolvers[1]?.(false);
  const d2 = await second;
  assert.equal(d2.allowed, false);
});

// ---------- BSEA-10: probe errno ----------

test("BSEA-10: access errno preserved (not-executable distinct from missing)", () => {
  const dir = mkdtempSync(join(tmpdir(), "bfbsea-probe-"));
  try {
    const file = join(dir, "helper");
    writeFileSync(file, "not a binary\n");
    chmodSync(file, 0o644);
    const probe = probeHost({ MADBLOX_STUDIO_MCP_PATH: file }, "linux", dir);
    assert.equal(probe.helperExists, true);
    assert.equal(probe.helperExecutable, false);
    assert.ok(probe.helperAccessError, "access errno preserved");
    const diags = hostDiagnostics(probe);
    assert.equal(diags[0]?.code, "HELPER_NOT_EXECUTABLE");
    assert.ok((diags[0]?.message ?? "").includes(probe.helperAccessError ?? ""), diags[0]?.message);
    assert.ok(/chmod|permission/i.test(diags[0]?.hint ?? ""), diags[0]?.hint);

    const broker = new StudioMcpBroker({ command: file });
    const explicit = broker.diagnostics().find((d) => d.code === "HELPER_MISSING");
    assert.ok(explicit, "explicit pathway keeps AC-4 pinned code");
    assert.ok(explicit.message.includes("not executable"), explicit.message);
    assert.ok(explicit.message.includes(probe.helperAccessError ?? ""), explicit.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- BSEA-11: quote-aware CMD + CLI helper line ----------

test("BSEA-11: quote-aware tokenization; CLI runs quoted spaced helper and prints it", () => {
  assert.deepEqual(parseCommandLine('"/a/My Helpers/stub" --flag "two words" plain').parts, [
    "/a/My Helpers/stub",
    "--flag",
    "two words",
    "plain",
  ]);
  assert.deepEqual(parseCommandLine(`'/a/My Helpers/stub' x`).parts, ["/a/My Helpers/stub", "x"]);
  assert.ok(parseCommandLine('"/unbalanced').error?.includes("unbalanced"));

  const dir = mkdtempSync(join(tmpdir(), "bfbsea-cli-"));
  try {
    const spacedDir = join(dir, "My Helpers");
    mkdirSync(spacedDir, { recursive: true });
    const stubPath = join(spacedDir, "stub with spaces.js");
    writeFileSync(stubPath, STUB);
    const spacedNode = join(spacedDir, "node bin");
    symlinkSync(process.execPath, spacedNode);
    const run = spawnSync(process.execPath, [CLI_JS], {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env,
        BFB_MODE: "ok",
        MADBLOX_STUDIO_MCP_CMD: `"${spacedNode}" "${stubPath}"`,
      },
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.ok(run.stdout.includes(`helper: ${spacedNode}`), run.stdout);
    assert.ok(run.stdout.includes("mini-a"), run.stdout);

    const bad = spawnSync(process.execPath, [CLI_JS], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, MADBLOX_STUDIO_MCP_CMD: '"/unbalanced' },
    });
    assert.equal(bad.status, 2, `${bad.stdout}\n${bad.stderr}`);
    assert.ok(bad.stderr.includes("MADBLOX_STUDIO_MCP_CMD_PARSE_FAILED"), bad.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- BSEA-12: stderr tail + protocol handshake cause ----------

test("BSEA-12: post-connect failure diagnostics include stderr tail", async () => {
  const { dir, broker } = makeStubDir("stderr-tools-error");
  try {
    await broker.start();
    await broker.listTools();
    await assert.rejects(broker.listTools(true), (error: unknown) => {
      assert.ok(error instanceof Error && error.message.includes("BFBSTDERR"), String(error));
      assert.ok(error instanceof Error && error.message.includes("tools boom BFB"), String(error));
      return true;
    });
    assert.ok(broker.diagnostics().some((d) => d.message.includes("BFBSTDERR")));
  } finally {
    await broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BSEA-12: garbage handshake classified protocol-cause, not bare timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bfbsea-garbage-"));
  const garbagePath = join(dir, "garbage.js");
  writeFileSync(
    garbagePath,
    [
      'process.stdout.write("this is not jsonrpc\\n");',
      'process.stderr.write("garbage reason BFB\\n");',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
  );
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [garbagePath],
    env: { ...process.env },
    requestTimeoutMs: 1200,
  });
  try {
    const t0 = Date.now();
    await broker.start();
    assert.ok(Date.now() - t0 < 15000);
    assert.equal(broker.state, "failed");
    const text = broker.diagnostics().map((d) => d.message).join("\n");
    assert.ok(broker.diagnostics().some((d) => d.code === "HELPER_NOT_RESPONDING"), text);
    assert.ok(/protocol\/transport error/i.test(text), text);
    assert.ok(text.includes("garbage reason BFB"), text);
  } finally {
    await broker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Fake DOM for renderer legs (BSEA-6/7/8/9; GUI-UNVERIFIED) ----------

class FakeClassList {
  private set = new Set<string>();
  constructor(private owner: FakeEl) {}
  add(c: string): void {
    this.set.add(c);
    this.owner.className = [...this.set].join(" ");
  }
  remove(c: string): void {
    this.set.delete(c);
    this.owner.className = [...this.set].join(" ");
  }
  contains(c: string): boolean {
    return this.set.has(c) || this.owner.className.split(" ").includes(c);
  }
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
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.text = String(v ?? "");
    this.children = [];
  }
  appendChild(child: FakeEl): FakeEl {
    this.children.push(child);
    return child;
  }
  replaceChildren(...children: FakeEl[]): void {
    this.children = children;
    this.text = "";
  }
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

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
async function settle(): Promise<void> {
  await tick();
  await tick();
  await tick();
}

interface FakeApi {
  refresh: () => Promise<unknown>;
  select: (id: string) => Promise<unknown>;
  setApprovalMode: (mode: string) => Promise<unknown>;
  approvalDecision: (id: string, allowed: boolean) => Promise<unknown>;
  explorerTree: () => Promise<unknown>;
  chatSend: (payload: unknown) => Promise<unknown>;
  onApprovalRequest: (fn: (req: unknown) => void) => void;
}

function baseSnapshot(): Record<string, unknown> {
  return {
    state: "ready",
    helperPath: "/stub/StudioMCP",
    port: 43117,
    diagnostics: [],
    sessions: [
      { studioId: "a", name: "Alpha" },
      { studioId: "b", name: "Beta" },
    ],
    selectedStudioId: "a",
    approvalMode: "read_only",
    tools: [],
    toolsError: null,
  };
}

async function makeRenderer(apiOverrides: Partial<FakeApi> = {}) {
  const els = new Map<string, FakeEl>();
  for (const id of RENDERER_IDS) els.set(id, new FakeEl("div"));
  els.get("approval-prompt")!.hidden = true;
  let approvalHandler: ((req: unknown) => void) | null = null;
  const api: FakeApi = {
    refresh: async () => baseSnapshot(),
    select: async () => ({ ok: true, selectedStudioId: "b", diagnostics: [] }),
    setApprovalMode: async (mode: string) => ({ ok: true, approvalMode: mode }),
    approvalDecision: async () => ({ ok: true }),
    explorerTree: async () => ({ tree: null, diagnostics: [] }),
    chatSend: async () => ({ providerText: "", steps: [], diagnostics: [] }),
    onApprovalRequest: (fn) => {
      approvalHandler = fn;
    },
    ...apiOverrides,
  };
  const document = {
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const el = new FakeEl("#text");
      el.textContent = text;
      return el;
    },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(APP_JS, "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settle();
  return { els, api, fireApprovalRequest: (req: unknown) => approvalHandler?.(req) };
}

test("BSEA-7: malformed diagnostic/session/explorer entries skipped, siblings render", async () => {
  const { els } = await makeRenderer({
    refresh: async () => ({
      ...baseSnapshot(),
      diagnostics: [
        null,
        { code: "GOOD_DIAG", severity: "warn", message: "good diag BFB", hint: "hint" },
        "junk",
      ],
      sessions: [null, { name: "no id BFB" }, { studioId: "a", name: "Alpha" }],
    }),
    explorerTree: async () => ({
      tree: [
        null,
        { name: "Good", className: "Script", children: [null, { name: "Kid", className: "Part" }] },
      ],
      diagnostics: [],
    }),
  });
  const diagText = els.get("diagnostics")!.textContent;
  assert.ok(diagText.includes("GOOD_DIAG"), diagText);
  assert.ok(diagText.includes("Skipped 2 malformed diagnostic entries"), diagText);
  const pickerText = els.get("session-picker")!.textContent;
  assert.ok(pickerText.includes("Alpha"), pickerText);
  assert.ok(!pickerText.includes("undefined"), pickerText);
  assert.ok(els.get("selection-status")!.textContent.includes("Skipped 2 malformed session entries"));

  await els.get("explorer-refresh")!.dispatch("click");
  await settle();
  const treeText = els.get("explorer-tree")!.textContent;
  assert.ok(treeText.includes("Good"), treeText);
  assert.ok(treeText.includes("Kid"), treeText);
  assert.ok(els.get("explorer-status")!.textContent.includes("Skipped 2 malformed Explorer entries"));
});

test("BSEA-8: picker rejection survives re-render until next success", async () => {
  let selectResult: unknown = { ok: false, selectedStudioId: "a", diagnostics: [] };
  const { els } = await makeRenderer({
    select: async () => selectResult,
  });
  const picker = els.get("session-picker")!;
  picker.value = "b";
  await picker.dispatch("change");
  await settle();
  assert.ok(
    els.get("selection-status")!.textContent.includes("Selection rejected"),
    els.get("selection-status")!.textContent,
  );
  await els.get("refresh-button")!.dispatch("click");
  await settle();
  assert.ok(
    els.get("selection-status")!.textContent.includes("Selection rejected"),
    `after refresh: ${els.get("selection-status")!.textContent}`,
  );
  selectResult = { ok: true, selectedStudioId: "b", diagnostics: [] };
  picker.value = "b";
  await picker.dispatch("change");
  await settle();
  assert.ok(els.get("selection-status")!.textContent.includes("Selected studio_id: b"));
});

test("BSEA-9: explorer status from latest result; null chat result is not success", async () => {
  let treeResult: unknown = {
    tree: { content: [{ type: "text", text: "not json BFB" }] },
    diagnostics: [],
  };
  const { els } = await makeRenderer({
    explorerTree: async () => treeResult,
    chatSend: async () => null,
  });
  await els.get("explorer-refresh")!.dispatch("click");
  await settle();
  assert.ok(els.get("explorer-status")!.textContent.includes("parse failed"), els.get("explorer-status")!.textContent);

  treeResult = { tree: [{ name: "Good", className: "Script" }], diagnostics: [] };
  await els.get("explorer-refresh")!.dispatch("click");
  await settle();
  assert.equal(els.get("explorer-status")!.textContent, "Explorer tree loaded.");

  els.get("chat-prompt")!.value = "hello BFB";
  await els.get("chat-send")!.dispatch("click");
  await settle();
  const chatStatus = els.get("chat-status")!.textContent;
  assert.ok(chatStatus.includes("no result returned"), chatStatus);
  assert.ok(!chatStatus.includes("Turn complete"), chatStatus);
});

test("BSEA-6: renderer queues prompts FIFO; stale decision keeps prompt visible", async () => {
  const decisions: Array<{ id: string; allowed: boolean }> = [];
  let refuseNext = false;
  const { els, fireApprovalRequest } = await makeRenderer({
    approvalDecision: async (id: string, allowed: boolean) => {
      decisions.push({ id, allowed });
      if (refuseNext) {
        refuseNext = false;
        return { ok: false, code: "APPROVAL_STALE_OR_UNKNOWN", diagnostics: [] };
      }
      return { ok: true };
    },
  });
  fireApprovalRequest({ id: "1", toolName: "multi_edit", toolClass: "write", summary: "first BFB", timeoutMs: 30000 });
  fireApprovalRequest({ id: "2", toolName: "multi_edit", toolClass: "write", summary: "second BFB", timeoutMs: 30000 });
  await settle();
  assert.ok(els.get("approval-summary")!.textContent.includes("first BFB"));
  assert.ok(!els.get("approval-summary")!.textContent.includes("second BFB"));
  assert.equal(els.get("approval-prompt")!.hidden, false);

  await els.get("approval-approve")!.dispatch("click");
  await settle();
  assert.deepEqual(decisions, [{ id: "1", allowed: true }]);
  assert.ok(els.get("approval-summary")!.textContent.includes("second BFB"));
  assert.equal(els.get("approval-prompt")!.hidden, false);

  refuseNext = true;
  await els.get("approval-approve")!.dispatch("click");
  await settle();
  assert.equal(els.get("approval-prompt")!.hidden, false, "stale refusal keeps prompt visible");
  assert.ok(els.get("chat-status")!.textContent.includes("APPROVAL_STALE_OR_UNKNOWN"));

  await els.get("approval-deny")!.dispatch("click");
  await settle();
  assert.equal(els.get("approval-prompt")!.hidden, true);
});
