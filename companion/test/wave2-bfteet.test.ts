import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ApprovalGate } from "../src/approvals";
import { runChatTurn } from "../src/chatTurn";
import { OpenAiCompatibleProvider } from "../src/providers";

/**
 * Wave 2 BF-TEET (issue #3): legs for findings F-3/F-4/F-5 only.
 * F-1/F-2 are expectation revisions in wave2-teet.test.ts (BE-17/INT-04/BE-20).
 */

const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");
const KEY = "sk-BFTEET-SECRET-do-not-leak";
// Real 0ms timers only poll observable conditions via until()/settle(), matching wave2-teet.test.ts; no fixed-duration waits.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function settle(n = 6) { for (let i = 0; n > i; i += 1) await sleep(0); }
async function until(fn: () => boolean, ms = 5000) {
  const started = Date.now();
  while (ms > Date.now() - started) { if (fn()) return true; await sleep(10); }
  return fn();
}

class FakeClassList {
  private set = new Set();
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
  attrs: { [k: string]: string } = {};
  value = "";
  disabled = false;
  hidden = false;
  tabIndex = -1;
  private listeners: { [t: string]: ((event?: unknown) => unknown)[] } = {};
  constructor(tag: string) { this.tagName = tag.toUpperCase(); this.classList = new FakeClassList(this); }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v || ""); this.children = []; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  replaceChildren(...children: FakeEl[]): void { this.children = children; this.text = ""; }
  setAttribute(name: string, v: string): void { this.attrs[name] = v; }
  getAttribute(name: string): string | undefined { return this.attrs[name]; }
  addEventListener(type: string, fn: (event?: unknown) => unknown): void {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type]!.push(fn);
  }
  async dispatch(type: string, event?: unknown) {
    if (type === "click" && this.disabled) return undefined;
    let result: unknown = undefined;
    for (const fn of this.listeners[type] || []) result = await fn(event);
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
function nodeSpans(r: { els: { [id: string]: FakeEl } }): FakeEl[] {
  return collectEls(r.els["explorer-tree"]!).filter((e) => e.className.includes("explorer-node"));
}
interface CapturedSend { prompt: string; selection: { ref: string; className?: string }[] }
async function makeRenderer(opts: { explorerTree?: (arg: unknown) => unknown; chatSend?: (payload: unknown) => unknown }) {
  const els: { [id: string]: FakeEl } = {};
  for (const id of RENDERER_IDS) els[id] = new FakeEl("div");
  els["approval-prompt"]!.hidden = true;
  const api: { [k: string]: unknown } = {
    refresh: async () => ({ state: "ready", helperPath: "/stub", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, approvalMode: "read_only", providerId: "fake", providerLabel: "Fake provider (test double)", providerProbeOk: true, tools: [], toolsError: null }),
    select: async () => ({ ok: true, diagnostics: [] }),
    setApprovalMode: async () => ({ ok: true, approvalMode: "read_only" }),
    explorerTree: opts.explorerTree || (async () => ({ tree: [], diagnostics: [] })),
    chatSend: opts.chatSend || (async () => ({ providerText: "", steps: [], diagnostics: [] })),
    approvalDecision: async () => ({ ok: true }),
    onApprovalRequest: () => undefined,
    onApprovalExpired: () => undefined,
  };
  const document = {
    getElementById: (id: string) => els[id] || null,
    createElement: (tag: string) => new FakeEl(tag),
    createTextNode: (text: string) => { const e = new FakeEl("#text"); e.textContent = text; return e; },
  };
  const window = { madbloxBroker: api };
  const code = readFileSync(APP_JS, "utf8");
  vm.runInNewContext(code, { document, window, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Map, Set, Array, Object, String, Number, Math, Date, RegExp, Error });
  await settle();
  return { els, api };
}

// ------------------------------------------------------------------ F-3
test("BF-F3: denied step headline is DENIED (not failed); executor-failed step keeps failed wording; applied unchanged", { timeout: 30000 }, async () => {
  const r = await makeRenderer({
    chatSend: async () => ({
      providerText: "turn",
      steps: [
        { toolName: "denied_tool", toolClass: "write", allowed: false, applied: false, summary: "s", diagnostic: { code: "TOOL_APPROVAL_DENIED", severity: "error", message: "user denied", hint: "re-propose" } },
        { toolName: "failed_tool", toolClass: "write", allowed: true, applied: false, summary: "s", diagnostic: { code: "TOOL_CALL_FAILED", severity: "error", message: "boom", hint: "retry" } },
        { toolName: "applied_tool", toolClass: "read", allowed: true, applied: true, summary: "s" },
      ],
      diagnostics: [],
    }),
  });
  r.els["chat-prompt"]!.value = "go";
  await r.els["chat-send"]!.dispatch("click");
  await until(() => r.els["chat-send"]!.disabled === false);
  await settle();
  const log = r.els["chat-log"]!.textContent;
  assert.match(log, /denied_tool \(write\) — DENIED/, "denied step must headline DENIED: " + log);
  assert.doesNotMatch(log, /denied_tool \(write\) — failed/, "denied step must not headline failed: " + log);
  assert.match(log, /TOOL_APPROVAL_DENIED/, "denial code must stay visible: " + log);
  assert.match(log, /failed_tool \(write\) — failed \(not applied\)/, "executor-failed control must keep failed wording: " + log);
  assert.match(log, /applied_tool \(read\) — applied/, "applied control unchanged: " + log);
});

// ------------------------------------------------------------------ F-4
test("BF-F4: backend-excluded stale selection is marked stale in attach line (text+class), dropped from next snapshot, good ref remains", { timeout: 30000 }, async () => {
  const captured: CapturedSend[] = [];
  let sendCount = 0;
  const tree = [{ name: "ServerScriptService", className: "ServerScriptService", children: [{ name: "Hello", className: "Script" }, { name: "World", className: "Script" }] }];
  const r = await makeRenderer({
    explorerTree: async () => ({ tree, diagnostics: [] }),
    chatSend: async (payload: unknown) => {
      const snap = payload as CapturedSend;
      captured.push(snap);
      sendCount += 1;
      if (sendCount === 1) {
        return {
          providerText: "world only",
          steps: [],
          diagnostics: [{ code: "SELECTION_CONTEXT_FAILED", severity: "warn", message: "Could not read Explorer selection \"ServerScriptService/Hello\" via inspect_instance: instance not found", hint: "turn continues without it" }],
        };
      }
      return { providerText: "second", steps: [], diagnostics: [] };
    },
  });
  await r.els["explorer-refresh"]!.dispatch("click");
  await settle();
  const hello = nodeSpans(r).find((s) => s.textContent.startsWith("Hello"))!;
  const world = nodeSpans(r).find((s) => s.textContent.startsWith("World"))!;
  assert.ok(hello && world, "tree spans for Hello+World must exist");
  await hello.dispatch("click"); await settle();
  await world.dispatch("click"); await settle();
  assert.equal(r.els["attached-selection"]!.textContent, "Attached to next prompt: ServerScriptService/Hello, ServerScriptService/World");
  r.els["chat-prompt"]!.value = "describe";
  await r.els["chat-send"]!.dispatch("click");
  await until(() => r.els["chat-send"]!.disabled === false);
  await settle();
  // first snapshot still sent both (backend excludes Hello downstream)
  assert.deepEqual(captured[0]!.selection.map((s) => s.ref), ["ServerScriptService/Hello", "ServerScriptService/World"]);
  const attachLine = r.els["attached-selection"]!.textContent;
  assert.doesNotMatch(attachLine, /Attached to next prompt:.*ServerScriptService\/Hello/, "stale Hello must not present as attached-current: " + attachLine);
  assert.match(attachLine, /Stale — not sent/, "attach line must mark stale with visible text: " + attachLine);
  assert.match(attachLine, /ServerScriptService\/Hello/, "stale ref must be named: " + attachLine);
  assert.match(attachLine, /Attached to next prompt: ServerScriptService\/World/, "World must remain attached-current: " + attachLine);
  assert.ok(r.els["attached-selection"]!.className.includes("attached-stale") || r.els["attached-selection"]!.classList.contains("attached-stale"), "attach line must carry stale class");
  // next snapshot drops the stale ref entirely
  r.els["chat-prompt"]!.value = "again";
  await r.els["chat-send"]!.dispatch("click");
  await until(() => r.els["chat-send"]!.disabled === false);
  await settle();
  assert.deepEqual(captured[1]!.selection.map((s) => s.ref), ["ServerScriptService/World"], "stale ref must be cleared from next snapshot");
});

// ------------------------------------------------------------------ F-5
test("BF-F5: HTTP 500 on turn makes exactly 1 request (no models-check fallthrough to chat), coded error; probe path unaffected", { timeout: 30000 }, async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(String(req.method) + " " + String(req.url));
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "boom" }));
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", () => resolve(undefined)); });
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object", "stub server must have an address");
    const port = addr.port;
    const provider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:" + port + "/v1", model: "real-model", apiKey: KEY, timeoutMs: 5000 });
    let caughtCode = "";
    let caughtMessage = "";
    try {
      await provider.proposeTurn({ prompt: "p", contextText: "", selectionRefs: [], availableTools: [] });
    } catch (e) {
      if (e && typeof e === "object" && "code" in e) caughtCode = String(e.code || "");
      if (!caughtCode && e && typeof e === "object" && "endpointCode" in e) caughtCode = String(e.endpointCode || "");
      caughtMessage = e instanceof Error ? e.message : String(e);
    }
    assert.equal(caughtCode, "PROVIDER_HTTP_FAILED", "turn 500 must surface coded PROVIDER_HTTP_FAILED, message=" + caughtMessage);
    assert.match(caughtMessage, /HTTP 500/, "coded error must name HTTP 500: " + caughtMessage);
    assert.equal(requests.length, 1, "exactly 1 request per user action on HTTP 500 turn, got " + requests.length + ": " + requests.join(", "));
    assert.match(requests[0] || "", /POST \/v1\/models/, "the single request is the models check: " + requests.join(", "));
    assert.doesNotMatch(requests.join(", "), /chat\/completions/, "no fallthrough chat request after 500 models check");
    // probe path unaffected: its own single 500 request, probe-failed diagnostic
    const probe = await provider.probe();
    assert.equal(probe.ok, false, "probe on 500 stub must fail");
    assert.equal(probe.diagnostic ? probe.diagnostic.code : "", "PROVIDER_PROBE_FAILED");
    assert.equal(requests.length, 2, "probe adds exactly its own 1 request, total=" + requests.length);
    // runChatTurn surfaces the same single-request failure as PROVIDER_TURN_FAILED HTTP 500
    const turn = await runChatTurn({ prompt: "p", provider, gate: new ApprovalGate({ mode: "full_auto" }), executor: async () => { throw new Error("executor must not run"); } });
    assert.ok(turn.diagnostics.some((d) => d.code === "PROVIDER_TURN_FAILED" && /HTTP 500/.test(d.message)), "runChatTurn must surface PROVIDER_TURN_FAILED HTTP 500, diags=" + JSON.stringify(turn.diagnostics));
    assert.equal(requests.length, 3, "runChatTurn turn adds exactly 1 more request, total=" + requests.length + ": " + requests.join(", "));
  } finally {
    await new Promise((resolve) => { server.close(() => resolve(undefined)); });
  }
});
