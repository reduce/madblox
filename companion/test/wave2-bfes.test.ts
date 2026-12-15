import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

/**
 * Wave-2 BF-ES (issue #3): ES-1..ES-6 empty/stale/expired surface legs.
 * Fake-DOM only. GUI bbox/computed-style legs: UNVERIFIED (no GUI probe
 * in this env; static index/style assertions stand in for structure).
 * AC-32 harness leg unchanged-failing per approvals (not touched here).
 */

const APP_JS = join(__dirname, "..", "..", "renderer", "app.js");
const INDEX_HTML = join(__dirname, "..", "..", "renderer", "index.html");
const STYLE_CSS = join(__dirname, "..", "..", "renderer", "style.css");
const MAIN_TS = join(__dirname, "..", "..", "src", "main.ts");
const PRELOAD_TS = join(__dirname, "..", "..", "src", "preload.ts");

class FakeText {
  textContent: string;
  className = "";
  children: any[] = [];
  constructor(t: string) { this.textContent = t; }
}
class FakeEl {
  tagName: string;
  children: any[] = [];
  private ownText = "";
  className = "";
  disabled = false;
  value = "";
  selected = false;
  hidden = false;
  listeners: any = new Map();
  classList = {
    add: (c: string) => { if (!this.className.split(" ").includes(c)) this.className = (this.className + " " + c).trim(); },
    remove: (c: string) => { this.className = this.className.split(" ").filter((x) => x !== c).join(" "); },
    contains: (c: string) => this.className.split(" ").includes(c),
  };
  constructor(tag: string) { this.tagName = tag; }
  set textContent(v: string) { this.ownText = v; this.children = []; }
  get textContent(): string { return this.ownText + this.children.map((c: any) => String(c.textContent ?? "")).join(""); }
  appendChild(c: any): any { this.children.push(c); return c; }
  replaceChildren(...cs: any[]): void { this.ownText = ""; this.children = [...cs]; }
  addEventListener(ev: string, fn: any): void { const a = this.listeners.get(ev) ?? []; a.push(fn); this.listeners.set(ev, a); }
}
async function settle() { for (let i = 0; i !== 40; i++) await new Promise((r) => setImmediate(r)); }
async function fire(el: any, ev: string) {
  const fns = el.listeners.get(ev) ?? [];
  let out: any;
  for (const fn of fns) out = await fn(undefined);
  return out;
}
function snap(over: any = {}): any {
  return { state: "ready", helperPath: "/stub/StudioMCP", port: 43117, diagnostics: [], sessions: [], selectedStudioId: null, tools: [], toolsError: null, approvalMode: "read_only", ...over };
}
async function loadRenderer(overrides: any = {}) {
  const state: any = { byId: new Map(), approvalCb: null, expiredCb: null };
  const doc = {
    getElementById(id: string): FakeEl {
      let el = state.byId.get(id);
      if (!el) { el = new FakeEl("div"); if (id === "approval-prompt") el.hidden = true; state.byId.set(id, el); }
      return el;
    },
    createElement(tag: string): FakeEl { return new FakeEl(tag); },
    createTextNode(t: string): FakeText { return new FakeText(t); },
  };
  const bridge: any = {
    refresh: overrides.refresh ?? (async () => snap()),
    explorerTree: overrides.explorerTree ?? (async () => ({ tree: [], diagnostics: [] })),
    chatSend: overrides.chatSend ?? (async () => ({ providerText: "", steps: [], diagnostics: [] })),
    setApprovalMode: overrides.setApprovalMode ?? (async (m: string) => ({ ok: true, approvalMode: m })),
    approvalDecision: overrides.approvalDecision ?? (async () => ({ ok: true })),
    select: overrides.select ?? (async () => ({ ok: true, selectedStudioId: null, diagnostics: [] })),
    onApprovalRequest: overrides.onApprovalRequest ?? ((cb: any) => { state.approvalCb = cb; }),
    onApprovalExpired: overrides.onApprovalExpired ?? ((cb: any) => { state.expiredCb = cb; }),
  };
  if (overrides.omitExplorerTree) delete bridge.explorerTree;
  if (overrides.omitSetApprovalMode) delete bridge.setApprovalMode;
  if (overrides.omitApprovalExpired) delete bridge.onApprovalExpired;
  const win = { madbloxBroker: bridge };
  runInContext(readFileSync(APP_JS, "utf8"), createContext({ document: doc, window: win, console, setTimeout, clearTimeout }), { filename: APP_JS });
  await settle();
  return state;
}
function walk(root: any, out: any[] = []): any[] {
  const stack: any[] = [root];
  const seen = new Set();
  while (stack.length !== 0) {
    const el: any = stack.pop();
    if (seen.has(el)) continue;
    seen.add(el); out.push(el);
    for (const c of el.children ?? []) if (c instanceof FakeEl) stack.push(c);
  }
  return out;
}
function allElements(r: any): any[] {
  const out: any[] = [];
  for (const el of r.byId.values()) out.push(...walk(el));
  return out;
}
function el(r: any, id: string): any { return r.byId.get(id); }

// ES-1: pre-load placeholder distinct from empty-result text; API-missing
// and throwing Load name failure+remedy and mark tree not-loaded.
test("ES-1: pre-load not-loaded placeholder; missing/throwing API marked not-loaded with remedy", { timeout: 30000 }, async () => {
  const r1 = await loadRenderer();
  assert.ok(el(r1, "explorer-tree").textContent.includes("No Explorer tree loaded yet"), el(r1, "explorer-tree").textContent);
  assert.ok(el(r1, "explorer-status").textContent.includes("No Explorer tree loaded yet"), el(r1, "explorer-status").textContent);
  assert.ok(!el(r1, "explorer-status").textContent.includes("Click a node"), el(r1, "explorer-status").textContent);
  assert.ok(!el(r1, "explorer-tree").textContent.includes("No Explorer tree reported"), el(r1, "explorer-tree").textContent);

  const r2 = await loadRenderer({ omitExplorerTree: true });
  await fire(el(r2, "explorer-refresh"), "click");
  await settle();
  assert.ok(el(r2, "explorer-status").textContent.includes("Explorer load failed"), el(r2, "explorer-status").textContent);
  assert.ok(el(r2, "explorer-status").textContent.includes("API unavailable"), el(r2, "explorer-status").textContent);
  assert.ok(el(r2, "explorer-status").textContent.includes("Remedy:"), el(r2, "explorer-status").textContent);
  assert.ok(el(r2, "explorer-status").textContent.includes("no Explorer tree is loaded"), el(r2, "explorer-status").textContent);
  assert.ok(el(r2, "explorer-tree").textContent.includes("no Explorer tree loaded"), el(r2, "explorer-tree").textContent);
  assert.ok(el(r2, "attached-selection").textContent.includes("No Explorer selection attached"), el(r2, "attached-selection").textContent);

  let fail = false;
  const r3 = await loadRenderer({
    explorerTree: async () => {
      if (fail) throw new Error("ipc down ES1");
      return { tree: [{ name: "GoodNode", ClassName: "Script" }], diagnostics: [] };
    },
  });
  await fire(el(r3, "explorer-refresh"), "click");
  await settle();
  assert.ok(el(r3, "explorer-tree").textContent.includes("GoodNode"), el(r3, "explorer-tree").textContent);
  fail = true;
  await fire(el(r3, "explorer-refresh"), "click");
  await settle();
  assert.ok(!el(r3, "explorer-tree").textContent.includes("GoodNode"), "stale tree leaked: " + el(r3, "explorer-tree").textContent);
  assert.ok(el(r3, "explorer-tree").textContent.includes("no Explorer tree loaded"), el(r3, "explorer-tree").textContent);
  assert.ok(el(r3, "explorer-status").textContent.includes("ipc down ES1"), el(r3, "explorer-status").textContent);
  assert.ok(el(r3, "explorer-status").textContent.includes("Open a place in Studio"), el(r3, "explorer-status").textContent);
});

// ES-2: all-entries-skipped load renders in-area no-nodes item + count.
test("ES-2: all-skipped load shows in-area item with skipped count, status consistent", { timeout: 30000 }, async () => {
  const r = await loadRenderer({
    explorerTree: async () => ({ tree: [null, 7, true], diagnostics: [] }),
  });
  await fire(el(r, "explorer-refresh"), "click");
  await settle();
  const treeText = el(r, "explorer-tree").textContent;
  const statusText = el(r, "explorer-status").textContent;
  assert.ok(treeText.includes("No Explorer tree reported"), treeText);
  assert.ok(treeText.includes("skipped 3"), treeText);
  assert.ok(statusText.includes("No nodes reported"), statusText);
  assert.ok(statusText.includes("skipped 3"), statusText);
  assert.ok(statusText.includes("Skipped 3 malformed"), statusText);
  assert.ok(el(r, "explorer-tree").children.length === 1, "expected single in-area item");
});

// ES-3: zero-turn chat placeholder visible, removed on first turn.
test("ES-3: zero-turn chat placeholder visible then removed on first turn", { timeout: 30000 }, async () => {
  const r = await loadRenderer({
    chatSend: async () => ({ providerText: "hello reply", steps: [], diagnostics: [] }),
  });
  const placeholders = allElements(r).filter((e: any) => String(e.className).split(/\s+/).includes("chat-empty"));
  assert.ok(placeholders.length === 1, "chat-empty count " + placeholders.length);
  assert.ok(el(r, "chat-log").textContent.includes("No chat turns yet."), el(r, "chat-log").textContent);
  el(r, "chat-prompt").value = "hi there";
  await fire(el(r, "chat-send"), "click");
  await settle();
  const after = allElements(r).filter((e: any) => String(e.className).split(/\s+/).includes("chat-empty"));
  assert.ok(after.length === 0, "placeholder not removed after first turn");
  assert.ok(el(r, "chat-log").textContent.includes("hello reply"), el(r, "chat-log").textContent);
});

// ES-4: expiry signalled main-to-renderer (static) and renderer marks the
// prompt expired, disables buttons, stays open refusing with coded refusal.
test("ES-4: expired approval labelled expired, disabled, still coded-refusing", { timeout: 30000 }, async () => {
  const mainSrc = readFileSync(MAIN_TS, "utf8");
  const preloadSrc = readFileSync(PRELOAD_TS, "utf8");
  assert.ok(mainSrc.includes("chat:approval-expired"), "main must send expiry");
  assert.ok(preloadSrc.includes("onApprovalExpired"), "preload must expose expiry");
  assert.ok(preloadSrc.includes("chat:approval-expired"), "preload expiry channel");

  const decisions: any[] = [];
  const r = await loadRenderer({
    approvalDecision: async (id: string, allowed: boolean) => {
      decisions.push([id, allowed]);
      return { ok: false, code: "APPROVAL_STALE_OR_UNKNOWN", diagnostic: { code: "APPROVAL_STALE_OR_UNKNOWN" } };
    },
  });
  assert.ok(typeof r.approvalCb === "function", "approval handler registered");
  assert.ok(typeof r.expiredCb === "function", "expiry handler registered");
  r.approvalCb({ id: "9", toolName: "script_write", toolClass: "Write", summary: "change it", timeoutMs: 30000 });
  await settle();
  assert.ok(el(r, "approval-prompt").hidden === false, "prompt shown");
  assert.ok(el(r, "approval-summary").textContent.includes("Approve within"), el(r, "approval-summary").textContent);
  r.expiredCb({ id: "9", code: "TOOL_APPROVAL_TIMEOUT" });
  await settle();
  assert.ok(el(r, "approval-prompt").hidden === false, "expired prompt remains open");
  assert.ok(el(r, "approval-summary").textContent.includes("expired"), el(r, "approval-summary").textContent);
  assert.ok(el(r, "approval-summary").textContent.includes("TOOL_APPROVAL_TIMEOUT"), el(r, "approval-summary").textContent);
  assert.ok(el(r, "approval-approve").disabled === true, "approve disabled after expiry");
  assert.ok(el(r, "approval-deny").disabled === true, "deny disabled after expiry");
  assert.ok(el(r, "chat-status").textContent.includes("TOOL_APPROVAL_TIMEOUT"), el(r, "chat-status").textContent);
  // Programmatic decide (bypassing disabled, as a stale click would arrive
  // before the disable paints in a real browser) is still refused coded.
  await fire(el(r, "approval-approve"), "click");
  await settle();
  assert.ok(decisions.length === 1 && decisions[0][0] === "9", JSON.stringify(decisions));
  assert.ok(el(r, "chat-status").textContent.includes("Approval decision refused (APPROVAL_STALE_OR_UNKNOWN)"), el(r, "chat-status").textContent);
  assert.ok(el(r, "approval-prompt").hidden === false, "AC-14d stay-open-refusing");
  assert.ok(el(r, "approval-approve").disabled === true, "still disabled after refusal");
  // A fresh prompt replaces the expired one and is live again.
  r.approvalCb({ id: "10", toolName: "script_write", toolClass: "Write", summary: "fresh", timeoutMs: 30000 });
  await settle();
  assert.ok(el(r, "approval-summary").textContent.includes("fresh"), el(r, "approval-summary").textContent);
  assert.ok(!el(r, "approval-summary").textContent.includes("expired"), el(r, "approval-summary").textContent);
  assert.ok(el(r, "approval-approve").disabled === false, "fresh prompt decidable");
});

// ES-5: mode select agreement on missing API and mode-less result.
test("ES-5: missing/mode-less setApprovalMode reverts loudly, never silent divergence", { timeout: 30000 }, async () => {
  const r1 = await loadRenderer({ omitSetApprovalMode: true });
  el(r1, "approval-mode").value = "full_auto";
  await fire(el(r1, "approval-mode"), "change");
  await settle();
  assert.ok(el(r1, "approval-mode").value === "read_only", "reverted, got " + el(r1, "approval-mode").value);
  assert.ok(el(r1, "approval-mode").disabled === true, "select error-disabled on missing API");
  assert.ok(el(r1, "chat-status").textContent.includes("Approval mode change failed"), el(r1, "chat-status").textContent);
  assert.ok(el(r1, "chat-status").textContent.includes("reverted to read_only"), el(r1, "chat-status").textContent);

  const r2 = await loadRenderer({ setApprovalMode: async () => ({ ok: true, approvalMode: null }) });
  el(r2, "approval-mode").value = "full_auto";
  await fire(el(r2, "approval-mode"), "change");
  await settle();
  assert.ok(el(r2, "approval-mode").value === "read_only", "mode-less reverted, got " + el(r2, "approval-mode").value);
  assert.ok(el(r2, "chat-status").textContent.includes("Approval mode change failed"), el(r2, "chat-status").textContent);
  assert.ok(el(r2, "chat-status").textContent.includes("no confirmed approval mode"), el(r2, "chat-status").textContent);

  const r3 = await loadRenderer({ setApprovalMode: async (m: string) => ({ ok: true, approvalMode: m }) });
  el(r3, "approval-mode").value = "approve_edits";
  await fire(el(r3, "approval-mode"), "change");
  await settle();
  assert.ok(el(r3, "approval-mode").value === "approve_edits", "confirmed mode sticks");
});

// ES-6: refresh failure marks diagnostics/tools/provider/mode stale or
// unknown with cause; a later success clears the marking.
test("ES-6: refresh failure marks areas stale/unknown; success re-enables", { timeout: 30000 }, async () => {
  let mode = "fail";
  const r = await loadRenderer({
    refresh: async () => {
      if (mode === "fail") throw new Error("broker down ES6");
      return snap({ approvalMode: "full_auto", providerLabel: "Claude Code" });
    },
  });
  assert.ok(el(r, "bridge-status").textContent.includes("Refresh failed"), el(r, "bridge-status").textContent);
  assert.ok(el(r, "bridge-status").textContent.includes("broker down ES6"), el(r, "bridge-status").textContent);
  assert.ok(el(r, "diagnostics").textContent.includes("Refresh failed"), el(r, "diagnostics").textContent);
  assert.ok(el(r, "diagnostics").textContent.includes("broker down ES6"), el(r, "diagnostics").textContent);
  assert.ok(el(r, "tools").textContent.includes("Refresh failed"), el(r, "tools").textContent);
  assert.ok(el(r, "tools").textContent.includes("broker down ES6"), el(r, "tools").textContent);
  assert.ok(el(r, "provider-label").textContent.includes("unknown (refresh failed)"), el(r, "provider-label").textContent);
  assert.ok(el(r, "approval-mode").disabled === true, "mode disabled until first success");

  mode = "ok";
  await fire(el(r, "refresh-button"), "click");
  await settle();
  assert.ok(el(r, "provider-label").textContent.includes("Current agent: Claude Code"), el(r, "provider-label").textContent);
  assert.ok(!el(r, "provider-label").textContent.includes("stale"), el(r, "provider-label").textContent);
  assert.ok(el(r, "approval-mode").value === "full_auto", "mode reflects gate, got " + el(r, "approval-mode").value);
  assert.ok(el(r, "approval-mode").disabled === false, "mode re-enabled after success");
  assert.ok(el(r, "diagnostics").textContent.includes("No diagnostics reported."), el(r, "diagnostics").textContent);

  mode = "fail";
  await fire(el(r, "refresh-button"), "click");
  await settle();
  assert.ok(el(r, "provider-label").textContent.includes("Claude Code"), el(r, "provider-label").textContent);
  assert.ok(el(r, "provider-label").textContent.includes("stale"), el(r, "provider-label").textContent);
  assert.ok(el(r, "diagnostics").textContent.includes("Refresh failed"), el(r, "diagnostics").textContent);
  assert.ok(el(r, "approval-mode").disabled === true, "mode disabled after later failure");
});

// Static seeded surfaces (GUI bbox/computed UNVERIFIED for these states).
test("ES static: index/style seed not-loaded, chat-empty, unknown provider, disabled mode", { timeout: 30000 }, async () => {
  const html = readFileSync(INDEX_HTML, "utf8");
  const css = readFileSync(STYLE_CSS, "utf8");
  assert.ok(html.includes("No Explorer tree loaded yet"), "explorer seed");
  assert.ok(!html.includes("Click a node to attach"), "no clickable-nodes claim pre-load");
  assert.ok(html.includes("chat-empty"), "chat placeholder seed");
  assert.ok(html.includes("No chat turns yet."), "chat placeholder text");
  assert.ok(html.includes("unknown (refreshing"), "provider unknown pre-refresh");
  assert.ok(css.includes(".chat-empty"), "chat-empty style");
  assert.ok(css.includes(".approval-expired"), "expired style");
  assert.ok(css.includes("min-height"), "chat-log min-height");
});
