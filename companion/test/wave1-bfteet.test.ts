import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BrokerNotReadyError, StudioMcpBroker } from "../src/broker";
import { parseStudioListDetailed } from "../src/sessions";

/**
 * Wave 1 BF-TEET regressions (TEET-1 partial-drop, TEET-2 tool dedupe).
 * Boundary (defined once in sessions.ts parser): dropped entries with
 * >=1 valid session kept = partial drop (parseError null, droppedCount>0,
 * broker warns, refresh succeeds); candidates present but 0 kept, error
 * envelopes, unparseable/non-array payloads = whole-payload failure
 * (parseError, broker throws SESSION_LIST_PARSE_FAILED, registry kept);
 * genuine [] = clean empty (NO_SESSIONS, no throw).
 * All-whitespace payload therefore uses whole-payload parse-fail semantics:
 * it claimed candidates, none usable, so it must not masquerade as
 * genuine-empty NO_SESSIONS (consistent with BSEA-1 truthfulness).
 */

const STUB = `
const { createInterface } = require("node:readline");
const fs = require("node:fs");
const mode = process.env.BFTEET_MODE || "file";
const sessFile = process.env.BFTEET_SESSIONS_FILE || "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
function result(id, r) { send({ jsonrpc: "2.0", id, result: r }); }
function fail(id, msg) { send({ jsonrpc: "2.0", id, error: { code: -32603, message: msg } }); }
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  const id = req.id ?? null;
  if (String(req.method || "").startsWith("notifications/")) return;
  if (req.method === "initialize") {
    return result(id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "bfteet-stub", version: "0.0.1" } });
  }
  if (req.method === "ping") return result(id, {});
  if (req.method === "tools/list") {
    if (mode === "dup-tools") {
      return result(id, { tools: [
        { name: "list_roblox_studios", description: "first-list", inputSchema: { type: "object", properties: {} } },
        { name: "multi_edit", description: "edit", inputSchema: { type: "object", properties: {} } },
        { name: "list_roblox_studios", description: "SECOND-duplicate", inputSchema: { type: "object", properties: {} } },
      ] });
    }
    return result(id, { tools: [
      { name: "list_roblox_studios", description: "list", inputSchema: { type: "object", properties: {} } },
    ] });
  }
  if (req.method === "tools/call") {
    const name = req.params && req.params.name;
    if (name === "list_roblox_studios") {
      if (mode === "error-envelope") {
        return result(id, { isError: true, content: [{ type: "text", text: "Studio exploded BFTEET" }] });
      }
      let payload = [];
      try { payload = JSON.parse(fs.readFileSync(sessFile, "utf8")); } catch { payload = []; }
      return result(id, { content: [{ type: "text", text: JSON.stringify(payload) }] });
    }
    return result(id, { content: [{ type: "text", text: "{}" }] });
  }
  return fail(id, "unknown method");
});
`;

interface Rig {
  dir: string;
  sessionsFile: string;
  broker: StudioMcpBroker;
}

function makeRig(mode: string, sessions: unknown): Rig {
  const dir = mkdtempSync(join(tmpdir(), "bfteet-"));
  const stubPath = join(dir, "stub.js");
  const sessionsFile = join(dir, "sessions.json");
  writeFileSync(stubPath, STUB);
  writeFileSync(sessionsFile, JSON.stringify(sessions));
  const broker = new StudioMcpBroker({
    command: process.execPath,
    args: [stubPath],
    env: { ...process.env, BFTEET_MODE: mode, BFTEET_SESSIONS_FILE: sessionsFile },
    requestTimeoutMs: 3000,
  });
  return { dir, sessionsFile, broker };
}

async function cleanup(rig: Rig): Promise<void> {
  await rig.broker.stop();
  rmSync(rig.dir, { recursive: true, force: true });
}
test("TEET-1: mixed whitespace-only + valid entries -> refresh ok, valid present, droppedCount>=1 surfaced", async () => {
  const payload = [
    { studio_id: "  ", name: "blank" },
    { studio_id: "valid-a", name: "A" },
    { studio_id: "", name: "empty" },
    { studio_id: "valid-b", name: "B" },
  ];
  const parsed = parseStudioListDetailed(payload);
  assert.equal(parsed.parseError, null);
  assert.ok(parsed.droppedCount >= 1, `droppedCount=${parsed.droppedCount}`);
  assert.deepEqual(parsed.sessions.map((s) => s.studioId), ["valid-a", "valid-b"]);

  const rig = makeRig("file", payload);
  try {
    await rig.broker.start();
    const sessions = await rig.broker.refreshSessions();
    assert.deepEqual(sessions.map((s) => s.studioId), ["valid-a", "valid-b"]);
    const diags = rig.broker.diagnostics();
    const dropped = diags.find((d) => d.code === "SESSION_LIST_ENTRIES_DROPPED");
    assert.ok(dropped, diags.map((d) => d.code).join(","));
    assert.equal(dropped.severity, "warn");
    assert.ok(dropped.message.includes(`dropped ${parsed.droppedCount}`), dropped.message);
    assert.ok(!diags.some((d) => d.code === "SESSION_LIST_PARSE_FAILED"), "partial drop must not throw/parse-fail");
  } finally {
    await cleanup(rig);
  }
});

test("TEET-1: all-whitespace payload -> parse-fail semantics (not genuine NO_SESSIONS), registry kept", async () => {
  const parsed = parseStudioListDetailed([{ studio_id: "  " }, { studio_id: "" }, { name: "orphan" }]);
  assert.deepEqual(parsed.sessions, []);
  assert.equal(parsed.droppedCount, 3);
  assert.ok(parsed.parseError?.includes("dropped all 3"), parsed.parseError ?? "");

  const rig = makeRig("file", [{ studio_id: "seed-a", name: "Seed" }]);
  try {
    await rig.broker.start();
    await rig.broker.refreshSessions();
    assert.equal(rig.broker.selectSession("seed-a"), true);
    writeFileSync(rig.sessionsFile, JSON.stringify([{ studio_id: "  " }, { studio_id: "   " }]));
    await assert.rejects(rig.broker.refreshSessions(), (error: unknown) => {
      assert.ok(error instanceof BrokerNotReadyError, String(error));
      assert.equal((error as BrokerNotReadyError).diagnostic.code, "SESSION_LIST_PARSE_FAILED");
      assert.ok((error as Error).message.includes("dropped all 2"), (error as Error).message);
      return true;
    });
    assert.deepEqual(rig.broker.registry.list().map((s) => s.studioId), ["seed-a"]);
    assert.equal(rig.broker.registry.selectedId(), "seed-a");
    const codes = rig.broker.diagnostics().map((d) => d.code);
    assert.ok(codes.includes("SESSION_LIST_PARSE_FAILED"), codes.join(","));
    assert.ok(!codes.includes("NO_SESSIONS"), codes.join(","));
  } finally {
    await cleanup(rig);
  }
});

test("TEET-1/BSEA-1: unreadable error envelope still throws coded, cause preserved; genuine [] unchanged", async () => {
  const exploded = parseStudioListDetailed({
    isError: true,
    content: [{ type: "text", text: "Studio exploded BFTEET" }],
  });
  assert.ok(exploded.parseError?.includes("Studio exploded BFTEET"), exploded.parseError ?? "");
  assert.ok(parseStudioListDetailed({ content: [{ type: "text", text: "not json at all {" }] }).parseError?.includes("unreadable"));
  assert.ok(parseStudioListDetailed(null).parseError?.includes("unreadable"));
  assert.equal(parseStudioListDetailed([]).parseError, null);
  assert.equal(parseStudioListDetailed({ content: [{ type: "text", text: "[]" }] }).parseError, null);

  const rig = makeRig("error-envelope", []);
  try {
    await rig.broker.start();
    await assert.rejects(rig.broker.refreshSessions(), (error: unknown) => {
      assert.ok(error instanceof BrokerNotReadyError, String(error));
      assert.equal((error as BrokerNotReadyError).diagnostic.code, "SESSION_LIST_PARSE_FAILED");
      assert.ok((error as Error).message.includes("Studio exploded BFTEET"), (error as Error).message);
      return true;
    });
    assert.ok(rig.broker.diagnostics().some((d) => d.code === "SESSION_LIST_PARSE_FAILED"));
  } finally {
    await cleanup(rig);
  }

  const empty = makeRig("file", []);
  try {
    await empty.broker.start();
    assert.deepEqual(await empty.broker.refreshSessions(), []);
    const codes = empty.broker.diagnostics().map((d) => d.code);
    assert.ok(codes.includes("NO_SESSIONS"), codes.join(","));
    assert.ok(!codes.includes("SESSION_LIST_PARSE_FAILED"), codes.join(","));
  } finally {
    await cleanup(empty);
  }
});

test("TEET-2: broker listTools dedupes by name, first wins", async () => {
  const rig = makeRig("dup-tools", []);
  try {
    await rig.broker.start();
    const tools = await rig.broker.listTools(true);
    assert.deepEqual(tools.map((t) => t.name), ["list_roblox_studios", "multi_edit"]);
    assert.equal(tools[0]?.description, "first-list");
    assert.equal(tools.filter((t) => t.name === "list_roblox_studios").length, 1);
    // Cached copy is the deduped list too.
    const cached = await rig.broker.listTools();
    assert.deepEqual(cached.map((t) => t.name), ["list_roblox_studios", "multi_edit"]);
  } finally {
    await cleanup(rig);
  }
});
