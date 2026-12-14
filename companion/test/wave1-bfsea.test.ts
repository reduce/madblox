import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import {
  BrokerNotReadyError,
  parseBrokerTimeoutMs,
  StudioMcpBroker,
} from "../src/broker";
import { hostDiagnostics, probeHost, type HostProbe } from "../src/diagnostics";
import { parseStudioListDetailed } from "../src/sessions";

/**
 * Wave 1 BF-SEA regressions (SEA-1..8). Headless legs run for real;
 * Electron-coupled legs (SEA-2 chat IPC, SEA-7 window/startup,
 * renderer bbox/computed-style rendering) are source-contract only
 * and marked GUI-UNVERIFIED in .wave/bf-SEA.md.
 */

const CLI_JS = join(__dirname, "../src/cli.js");
const MAIN_TS = join(__dirname, "../../src/main.ts");
const APP_JS = join(__dirname, "../../renderer/app.js");

const MINI_STUB = `
const { createInterface } = require("node:readline");
const mode = process.env.MINI_MODE || "ok";
let listCalls = 0;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
function result(id, r) { send({ jsonrpc: "2.0", id, result: r }); }
function fail(id, msg) { send({ jsonrpc: "2.0", id, error: { code: -32603, message: msg } }); }
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  const id = req.id ?? null;
  if (String(req.method || "").startsWith("notifications/")) return;
  if (req.method === "initialize") {
    return result(id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mini-stub", version: "0.0.1" } });
  }
  if (req.method === "ping") return result(id, {});
  if (req.method === "tools/list") {
    if (mode === "fail-legs") return fail(id, "mini tools boom");
    return result(id, { tools: [
      { name: "list_roblox_studios", description: "list", inputSchema: { type: "object", properties: {} } },
      { name: "search_game_tree", description: "tree", inputSchema: { type: "object", properties: {} } },
    ] });
  }
  if (req.method === "tools/call") {
    const name = req.params && req.params.name;
    if (name === "list_roblox_studios") {
      if (mode === "fail-legs") return fail(id, "mini sessions boom");
      listCalls += 1;
      if (mode === "malformed-second" && listCalls > 1) {
        return result(id, { content: [{ type: "text", text: "[{\\"studio_id\\": \\"truncated\\"" }] });
      }
      return result(id, { content: [{ type: "text", text: JSON.stringify([{ studio_id: "mini-a", name: "Mini A" }]) }] });
    }
    return result(id, { content: [{ type: "text", text: "{}" }] });
  }
  return fail(id, "unknown method");
});
`;

function makeStubDir(): { dir: string; stubPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "bfsea-"));
  const stubPath = join(dir, "miniStub.js");
  writeFileSync(stubPath, MINI_STUB);
  return { dir, stubPath };
}

function runCli(stubPath: string, mode: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI_JS], {
    encoding: "utf8",
    timeout: 30000,
    env: {
      ...process.env,
      MINI_MODE: mode,
      MADBLOX_STUDIO_MCP_CMD: `${process.execPath} ${stubPath}`,
      ...extraEnv,
    },
  });
}

// ---------- SEA-6: timeout env parsing (unit) ----------

test("SEA-6: invalid MADBLOX_BROKER_TIMEOUT_MS falls back to 5000 with a named diagnostic", () => {
  for (const raw of ["abc", "5s", "0", "-1"]) {
    const parsed = parseBrokerTimeoutMs(raw);
    assert.equal(parsed.timeoutMs, undefined, raw);
    assert.equal(parsed.diagnostic?.code, "BROKER_TIMEOUT_INVALID", raw);
    assert.ok(parsed.diagnostic?.message.includes(raw), raw);
    assert.ok(parsed.diagnostic?.message.includes("5000"), raw);
  }
  assert.deepEqual(parseBrokerTimeoutMs("15000"), { timeoutMs: 15000, diagnostic: null });
  assert.deepEqual(parseBrokerTimeoutMs(undefined), { timeoutMs: undefined, diagnostic: null });
  assert.deepEqual(parseBrokerTimeoutMs("  "), { timeoutMs: undefined, diagnostic: null });
});

// ---------- SEA-1: CLI exit codes ----------

test("SEA-1: CLI success control exits 0 and lists sessions/tools", () => {
  const { dir, stubPath } = makeStubDir();
  try {
    const run = runCli(stubPath, "ok");
    assert.equal(run.status, 0, `stdout:${run.stdout}\nstderr:${run.stderr}`);
    assert.ok(run.stdout.includes("sessions (1)"), run.stdout);
    assert.ok(run.stdout.includes("mini-a"), run.stdout);
    assert.ok(run.stdout.includes("tools (2)"), run.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SEA-1: CLI refresh/list failure exits non-zero and stderr names the cause (no fabricated empty success)", () => {
  const { dir, stubPath } = makeStubDir();
  try {
    const run = runCli(stubPath, "fail-legs");
    assert.notEqual(run.status, 0, `stdout:${run.stdout}\nstderr:${run.stderr}`);
    const stderr = run.stderr ?? "";
    assert.ok(stderr.includes("FAILED"), stderr);
    assert.ok(stderr.includes("mini sessions boom"), stderr);
    assert.ok(stderr.includes("mini tools boom"), stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SEA-1/SEA-6: CLI with invalid timeout env still succeeds but loudly names BROKER_TIMEOUT_INVALID", () => {
  const { dir, stubPath } = makeStubDir();
  try {
    const run = runCli(stubPath, "ok", { MADBLOX_BROKER_TIMEOUT_MS: "abc" });
    assert.equal(run.status, 0, `stdout:${run.stdout}\nstderr:${run.stderr}`);
    assert.ok((run.stderr ?? "").includes("BROKER_TIMEOUT_INVALID"), run.stderr);
    assert.ok((run.stderr ?? "").includes("abc"), run.stderr);
    assert.ok((run.stderr ?? "").includes("5000"), run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- SEA-5: corrupt session payload ----------

test("SEA-5: parseStudioListDetailed distinguishes corrupt/shape-drifted payloads from genuine empty", () => {
  const truncated = parseStudioListDetailed({
    content: [{ type: "text", text: '[{"studio_id": "x"' }],
  });
  assert.deepEqual(truncated.sessions, []);
  assert.ok(truncated.parseError?.includes("not valid JSON"), truncated.parseError ?? "");

  const drifted = parseStudioListDetailed([{ mystery_id: "q1", name: "Nope" }]);
  assert.deepEqual(drifted.sessions, []);
  assert.ok(drifted.parseError?.includes("no recognisable studio_id"), drifted.parseError ?? "");

  const genuineEmpty = parseStudioListDetailed({ content: [{ type: "text", text: "[]" }] });
  assert.deepEqual(genuineEmpty.sessions, []);
  assert.equal(genuineEmpty.parseError, null);
});

test("SEA-5: broker keeps known registry and emits SESSION_LIST_PARSE_FAILED (never NO_SESSIONS) on corrupt refresh", async () => {
  const { dir, stubPath } = makeStubDir();
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [stubPath],
    env: { ...process.env, MINI_MODE: "malformed-second" },
    requestTimeoutMs: 3000,
  });
  try {
    await broker.start();
    assert.equal(broker.state, "ready");
    const first = await broker.refreshSessions();
    assert.equal(first.length, 1);
    assert.equal(broker.selectSession("mini-a"), true);

    await assert.rejects(broker.refreshSessions(), (error: unknown) => {
      assert.ok(error instanceof BrokerNotReadyError);
      assert.equal(error.diagnostic.code, "SESSION_LIST_PARSE_FAILED");
      assert.ok(error.diagnostic.message.includes("not valid JSON"), error.diagnostic.message);
      return true;
    });

    // Registry + selection preserved; diagnostic is distinct, not NO_SESSIONS.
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

// ---------- SEA-8: errno-aware probes ----------

test("SEA-8: symlink-loop helper path yields HELPER_INACCESSIBLE naming ELOOP, not HELPER_MISSING", () => {
  const dir = mkdtempSync(join(tmpdir(), "bfsea-loop-"));
  try {
    const loopPath = join(dir, "loop");
    symlinkSync(loopPath, loopPath);
    const probe = probeHost({ MADBLOX_STUDIO_MCP_PATH: loopPath }, "linux", dir);
    assert.equal(probe.helperProbeError, "ELOOP");
    const diags = hostDiagnostics(probe);
    assert.equal(diags[0]?.code, "HELPER_INACCESSIBLE");
    assert.ok(diags[0]?.message.includes("ELOOP"), diags[0]?.message);
    assert.ok(diags[0]?.hint.includes("ELOOP") || diags[0]?.hint.includes("permission"), diags[0]?.hint);
    assert.notEqual(diags[0]?.code, "HELPER_MISSING");

    // Broker explicit-command leg carries the same errno distinction.
    const broker = new StudioMcpBroker({ command: loopPath });
    const brokerDiags = broker.diagnostics();
    assert.ok(brokerDiags.some((d) => d.code === "HELPER_INACCESSIBLE" && d.message.includes("ELOOP")), JSON.stringify(brokerDiags));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SEA-8: EACCES probe error yields HELPER_INACCESSIBLE (fabricated probe; chmod leg is user-dependent)", () => {
  const probe: HostProbe = {
    platform: "darwin",
    overridePath: "/noaccess/StudioMCP",
    helperPath: "/noaccess/StudioMCP",
    helperExists: false,
    helperExecutable: false,
    studioAppPath: "/Applications/RobloxStudio.app",
    studioAppExists: false,
    helperProbeError: "EACCES",
  };
  const diags = hostDiagnostics(probe);
  assert.equal(diags[0]?.code, "HELPER_INACCESSIBLE");
  assert.ok(diags[0]?.message.includes("EACCES"));
  assert.ok(diags[0]?.hint.includes("permission"));
});

// ---------- SEA-2 / SEA-6(GUI) / SEA-7: source contracts (GUI-UNVERIFIED) ----------

test("SEA-2/SEA-6/SEA-7: main.ts source contracts (GUI-UNVERIFIED — Electron legs)", () => {
  const src = readFileSync(MAIN_TS, "utf8");
  // SEA-2: listTools failure aborts the chat turn with a coded diagnostic.
  assert.ok(src.includes("Chat turn was not run"), "SEA-2 aborted-turn diagnostic");
  assert.ok(src.includes("TOOLS_LIST_FAILED"), "SEA-2 fallback code");
  assert.ok(src.includes("BrokerNotReadyError"), "SEA-2 preserves broker diagnostic code");
  assert.ok(!src.includes("catch {\n      availableTools = [];"), "SEA-2 must not swallow to empty tools");
  // SEA-6: GUI reads the same validated timeout env (no unread var, no silent discard).
  assert.ok(
    src.includes("parseBrokerTimeoutMs(process.env.MADBLOX_BROKER_TIMEOUT_MS)"),
    "SEA-6 GUI must read MADBLOX_BROKER_TIMEOUT_MS via the shared parser",
  );
  // SEA-7: loadFile Caught + startup body wrapped with dialog + quit.
  assert.ok(src.includes("win.loadFile(rendererPath).catch"), "SEA-7 loadFile caught");
  assert.ok(src.includes("dialog.showErrorBox"), "SEA-7 user-visible startup diagnostic");
  assert.match(src, /try \{\s*await startBrokerStack\(\);/, "SEA-7 startup body wrapped");
  assert.ok(!src.includes("void win.loadFile("), "SEA-7 no floating loadFile");
});

// ---------- Fake DOM for renderer legs (SEA-3, SEA-4) ----------

class FakeClassList {
  private set = new Set<string>();
  add(name: string): void { this.set.add(name); }
  remove(name: string): void { this.set.delete(name); }
  contains(name: string): boolean { return this.set.has(name); }
}

class FakeEl {
  tagName: string;
  children: FakeEl[] = [];
  className = "";
  classList = new FakeClassList();
  value = "";
  selected = false;
  disabled = false;
  hidden = false;
  private text = "";
  private listeners = new Map<string, Array<(...args: never[]) => unknown>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    this.text = String(value ?? "");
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
    for (const fn of this.listeners.get(type) ?? []) {
      result = await fn();
    }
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

// Real-timer exception: app.js fires `void load()` with no exposed promise,
// so only a 0ms event-loop turn (not a duration guess) lets it settle.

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
    onApprovalRequest: (fn) => { approvalHandler = fn; },
    ...apiOverrides,
  };
  // Re-wrap onApprovalRequest so tests can always reach the registered handler.
  const registered: FakeApi = { ...api };
  if (!apiOverrides.onApprovalRequest) {
    registered.onApprovalRequest = (fn) => { approvalHandler = fn; };
  }
  const document = {
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => {
      const el = new FakeEl("#text");
      el.textContent = text;
      return el;
    },
  };
  const window = { madbloxBroker: registered };
  const code = readFileSync(APP_JS, "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, Promise, JSON, Map, Set, Array, Object, String, Number, Math });
  await settle();
  return {
    els,
    api: registered,
    fireApprovalRequest: (req: unknown) => approvalHandler?.(req),
  };
}

// ---------- SEA-4: unwrapTree graceful degradation ----------

test("SEA-4: prose first text part does not abort a later valid JSON tree part", async () => {
  const { els } = await makeRenderer({
    explorerTree: async () => ({
      tree: {
        content: [
          { type: "text", text: "<prose preamble, not JSON>" },
          {
            type: "text",
            text: JSON.stringify([
              { name: "Workspace", className: "DataModel", children: [{ name: "Script1", className: "Script" }] },
            ]),
          },
        ],
      },
      diagnostics: [],
    }),
  });
  const treeEl = els.get("explorer-tree")!;
  await els.get("explorer-refresh")!.dispatch("click");
  await settle();
  assert.ok(treeEl.textContent.includes("Workspace"), treeEl.textContent);
  assert.ok(treeEl.textContent.includes("Script1"), treeEl.textContent);
  assert.ok(!treeEl.textContent.includes("No Explorer tree reported"), treeEl.textContent);
});

test("SEA-4: prose text part falls through to structuredContent siblings", async () => {
  const { els } = await makeRenderer({
    explorerTree: async () => ({
      tree: {
        content: [{ type: "text", text: "prose only" }],
        structuredContent: [{ name: "FallbackNode", className: "Folder" }],
      },
      diagnostics: [],
    }),
  });
  await els.get("explorer-refresh")!.dispatch("click");
  await settle();
  assert.ok(els.get("explorer-tree")!.textContent.includes("FallbackNode"), els.get("explorer-tree")!.textContent);
});

test("SEA-4: all-parts-corrupt shows parse diagnostic in explorer status, not just generic empty", async () => {
  const { els } = await makeRenderer({
    explorerTree: async () => ({
      tree: { content: [{ type: "text", text: '[{"name": "Truncated"' }] },
      diagnostics: [],
    }),
  });
  await els.get("explorer-refresh")!.dispatch("click");
  await settle();
  assert.ok(els.get("explorer-tree")!.textContent.includes("No Explorer tree reported"));
  const status = els.get("explorer-status")!.textContent;
  assert.ok(status.includes("parse failed"), status);
});

// ---------- SEA-3: picker / mode / approval rejection resync ----------

test("SEA-3: picker IPC rejection reverts to last known selection with diagnostic status", async () => {
  const { els } = await makeRenderer({
    select: async () => { throw new Error("IPC down picker"); },
  });
  const picker = els.get("session-picker")!;
  picker.value = "b";
  await picker.dispatch("change");
  await settle();
  assert.equal(picker.value, "a");
  const status = els.get("selection-status")!.textContent;
  assert.ok(status.includes("Selection failed"), status);
  assert.ok(status.includes("IPC down picker"), status);
});

test("SEA-3: approval-mode IPC rejection reverts control to gate mode with diagnostic status", async () => {
  const { els } = await makeRenderer({
    setApprovalMode: async () => { throw new Error("IPC down mode"); },
  });
  const modeEl = els.get("approval-mode")!;
  modeEl.value = "full_auto";
  await modeEl.dispatch("change");
  await settle();
  assert.equal(modeEl.value, "read_only");
  const status = els.get("chat-status")!.textContent;
  assert.ok(status.includes("Approval mode change failed"), status);
  assert.ok(status.includes("IPC down mode"), status);
});

test("SEA-3: approval-decision IPC rejection keeps prompt open; retry success hides it", async () => {
  let attempts = 0;
  const { els, fireApprovalRequest } = await makeRenderer({
    approvalDecision: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("IPC down approval");
      return { ok: true };
    },
  });
  fireApprovalRequest({ id: "42", toolName: "multi_edit", toolClass: "write", summary: "edit", timeoutMs: 30000 });
  const promptEl = els.get("approval-prompt")!;
  assert.equal(promptEl.hidden, false);

  await els.get("approval-approve")!.dispatch("click");
  await settle();
  assert.equal(promptEl.hidden, false);
  const status = els.get("chat-status")!.textContent;
  assert.ok(status.includes("Approval decision failed"), status);
  assert.ok(status.includes("IPC down approval"), status);

  await els.get("approval-approve")!.dispatch("click");
  await settle();
  assert.equal(attempts, 2);
  assert.equal(promptEl.hidden, true);
});
