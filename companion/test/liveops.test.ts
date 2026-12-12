import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { LiveOpsClient, LIVEOPS_OPERATIONS, classifyLiveOpsOperation } from "../src/liveops";
import { discoverDefaultSkills } from "../src/skills/discovery";
import { selectSkills } from "../src/skills/router";
import { classifyTool } from "../src/toolClassification";
import type { ToolExecutor } from "../src/chatTurn";

/**
 * Headless #9 liveops tests: bundled-skill routing through the real
 * skills discovery/router, the conservative write-class operation
 * table, and approval-gate denials. Open Cloud schemas are
 * unobserved live — fakes prove companion-side gating/routing only.
 */

test("liveops: every operation is write-class, via write-class open_cloud_invoke", () => {
  assert.equal(classifyTool("open_cloud_invoke"), "write");
  assert.ok(LIVEOPS_OPERATIONS.length > 0);
  for (const entry of LIVEOPS_OPERATIONS) {
    assert.equal(entry.toolClass, "write", entry.operation);
    assert.equal(entry.tool, "open_cloud_invoke", entry.operation);
    assert.equal(classifyLiveOpsOperation(entry.operation), "write", entry.operation);
  }
  assert.equal(classifyLiveOpsOperation("publish_everything"), undefined);
});

test("liveops: skills router selects bundled madblox-liveops for analytics questions", () => {
  const discovered = discoverDefaultSkills();
  const liveops = discovered.skills.find((s) => s.name === "madblox-liveops");
  assert.ok(liveops, `madblox-liveops discovered (diagnostics: ${discovered.diagnostics.map((d) => d.code).join(", ")})`);
  assert.equal(liveops?.origin, "bundled");
  assert.match(liveops?.body ?? "", /open_cloud_invoke/);

  const prompts = [
    "open cloud analytics liveops: daily active users and retention this week",
    "how many visits and revenue did my universe get?",
    "liveops metrics: monthly active users trend",
  ];
  for (const prompt of prompts) {
    const selected = selectSkills(discovered.skills, prompt);
    assert.equal(selected[0]?.skill.name, "madblox-liveops", prompt);
  }
});

function recordingExecutor(calls: { name: string; args: { [key: string]: unknown } }[]): ToolExecutor {
  return async (name, args) => {
    calls.push({ name, args });
    return { content: [{ type: "text", text: JSON.stringify({ dau: 42, operation: args.operation }) }] };
  };
}

test("liveops: full_auto query runs gated open_cloud_invoke and summarises", async () => {
  const calls: { name: string; args: { [key: string]: unknown } }[] = [];
  const client = new LiveOpsClient({
    executor: recordingExecutor(calls),
    gate: new ApprovalGate({ mode: "full_auto" }),
  });
  const result = await client.query({
    operation: "daily_active_users",
    universeId: 123,
    params: { days: 7 },
    question: "DAU this week?",
  });
  assert.equal(result.ok, true);
  assert.equal(result.toolClass, "write");
  assert.match(result.summary, /42/);
  assert.match(result.text, /DAU this week/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "open_cloud_invoke");
  assert.equal(calls[0]?.args.operation, "daily_active_users");
  assert.equal(calls[0]?.args.universe_id, 123);
});

test("liveops: read_only denies before the executor is touched", async () => {
  const calls: { name: string; args: { [key: string]: unknown } }[] = [];
  const client = new LiveOpsClient({
    executor: recordingExecutor(calls),
    gate: new ApprovalGate({ mode: "read_only" }),
  });
  const result = await client.query({ operation: "visits", universeId: 123 });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0]?.code, "TOOL_WRITE_DENIED_READ_ONLY");
  assert.deepEqual(calls, []);
});

test("liveops: approve_edits denial blocks, approval allows", async () => {
  const deniedCalls: { name: string; args: { [key: string]: unknown } }[] = [];
  const denying = new LiveOpsClient({
    executor: recordingExecutor(deniedCalls),
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => false }),
  });
  const denied = await denying.query({ operation: "retention" });
  assert.equal(denied.ok, false);
  assert.equal(denied.diagnostics[0]?.code, "TOOL_APPROVAL_DENIED");
  assert.deepEqual(deniedCalls, []);

  const allowedCalls: { name: string; args: { [key: string]: unknown } }[] = [];
  const allowing = new LiveOpsClient({
    executor: recordingExecutor(allowedCalls),
    gate: new ApprovalGate({ mode: "approve_edits", approve: async () => true }),
  });
  const allowed = await allowing.query({ operation: "retention" });
  assert.equal(allowed.ok, true);
  assert.equal(allowedCalls.length, 1);
});

test("liveops: unknown operation refused before gate/executor even in full_auto", async () => {
  const calls: { name: string; args: { [key: string]: unknown } }[] = [];
  const client = new LiveOpsClient({
    executor: recordingExecutor(calls),
    gate: new ApprovalGate({ mode: "full_auto" }),
  });
  const result = await client.query({ operation: "spend_robux", universeId: 123 });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0]?.code, "LIVEOPS_OPERATION_UNSUPPORTED");
  assert.deepEqual(calls, []);
});
