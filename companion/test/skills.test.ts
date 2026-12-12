import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ApprovalGate } from "../src/approvals";
import { runChatTurn, type ToolExecutor } from "../src/chatTurn";
import {
  FakeProvider,
  OpenAiCompatibleProvider,
  SpawnCliProvider,
  type FetchLike,
} from "../src/providers";
import {
  bundledSkillsDir,
  discoverDefaultSkills,
  discoverSkills,
  installBundledPack,
  installSkills,
  parseSkillFile,
  routeSkillsForPrompt,
  selectSkills,
  SKILL_FRONTMATTER_INVALID,
  SKILLS_DIR_MISSING,
} from "../src/skills/index";

/**
 * Headless #5 tests: frontmatter parsing (incl. malformed), discovery
 * diagnostics, router selection (fewest, correct), provider-context
 * injection (fake + API + spawn payload), and the idempotent,
 * never-overwrite installer against a temp HOME. No real agent turns.
 */

// Tests run compiled from dist/test/, so climb back to companion/test/fixtures.
const FIXTURES_CANDIDATES = [
  join(__dirname, "..", "..", "test", "fixtures", "skills"),
  join(__dirname, "fixtures", "skills"),
];
const FIXTURES = FIXTURES_CANDIDATES.find((c) => existsSync(c)) ?? FIXTURES_CANDIDATES[0] ?? "";

function fixtureSkills() {
  return discoverSkills([{ dir: FIXTURES, origin: "custom" }]);
}

test("frontmatter: valid skill parses name/description/keywords/body", () => {
  const parsed = parseSkillFile(
    "---\nname: demo\ndescription: A demo skill.\nkeywords: [alpha, beta]\n---\n\n# Demo\n\nBody text.\n",
    { path: "/x/demo/SKILL.md", dirName: "demo", origin: "custom" },
  );
  assert.equal(parsed.diagnostics.length, 0);
  assert.equal(parsed.skill?.name, "demo");
  assert.equal(parsed.skill?.description, "A demo skill.");
  assert.deepEqual(parsed.skill?.keywords, ["alpha", "beta"]);
  assert.match(parsed.skill?.body ?? "", /Body text/);
});

test("frontmatter: folded description and block-list keywords parse", () => {
  const { skills } = fixtureSkills();
  const beta = skills.find((s) => s.name === "beta-luau-quality");
  assert.ok(beta);
  assert.deepEqual(beta.keywords, ["stylua", "strict"]);
});

test("frontmatter: missing block and missing name are diagnostics, not crashes", () => {
  const noBlock = parseSkillFile("# hi\n", { path: "/x/a/SKILL.md", dirName: "a", origin: "custom" });
  assert.equal(noBlock.skill, undefined);
  assert.equal(noBlock.diagnostics[0]?.code, SKILL_FRONTMATTER_INVALID);

  const unclosed = parseSkillFile("---\nname: a\ndescription: d\n", { path: "/x/a/SKILL.md", dirName: "a", origin: "custom" });
  assert.equal(unclosed.skill, undefined);

  const { skills, diagnostics } = fixtureSkills();
  assert.deepEqual(skills.map((s) => s.name).sort(), ["alpha-door", "beta-luau-quality"]);
  assert.ok(diagnostics.filter((d) => d.code === SKILL_FRONTMATTER_INVALID).length >= 2);
});

test("discovery: missing pack dir is a diagnostic, skills list empty", () => {
  const { skills, diagnostics } = discoverSkills([{ dir: join(FIXTURES, "does-not-exist"), origin: "custom" }]);
  assert.deepEqual(skills, []);
  assert.ok(diagnostics.some((d) => d.code === SKILLS_DIR_MISSING));
});

test("discovery: bundled pack loads madblox's four MIT skills", () => {
  const { skills, diagnostics } = discoverDefaultSkills({});
  const names = skills.map((s) => s.name);
  for (const expected of ["madblox-luau-quality", "madblox-playtest-debug", "madblox-rojo-project", "madblox-studio-loop"]) {
    assert.ok(names.includes(expected), expected);
  }
  // Bundled copies dedupe silently against the repo pack: no duplicate diagnostics.
  assert.ok(!diagnostics.some((d) => d.code === "SKILL_DUPLICATE"), JSON.stringify(diagnostics));
  assert.ok(bundledSkillsDir().endsWith(join("companion", "skills")) || bundledSkillsDir().endsWith("skills"));
});

test("router: picks the correct skill per prompt and loads fewest", () => {
  const { skills } = fixtureSkills();
  const door = selectSkills(skills, "Make the door open when the player touches it");
  assert.deepEqual(door.map((s) => s.skill.name), ["alpha-door"]);

  const luau = selectSkills(skills, "Fix StyLua formatting and strict typing in my Luau");
  assert.equal(luau[0]?.skill.name, "beta-luau-quality");
  assert.ok(luau.length <= 2);

  const none = selectSkills(skills, "Write a poem about cats and autumn leaves");
  assert.deepEqual(none, []);

  // Explicit skill-name mention wins via the name bonus.
  const named = selectSkills(skills, "Please apply beta-luau-quality to this file");
  assert.equal(named[0]?.skill.name, "beta-luau-quality");
});

test("router: bundled pack prompts route to the matching madblox skill", () => {
  const { skills } = discoverDefaultSkills({});
  const cases: Array<[string, string]> = [
    ["Reproduce the bug in a playtest, capture console evidence, fix and re-test", "madblox-playtest-debug"],
    ["Scaffold a new Rojo project from the template and run the headless build gates", "madblox-rojo-project"],
    ["Inspect the live place in Studio and edit the script there, then save", "madblox-studio-loop"],
    ["Run StyLua and luau-lsp analyze, keep --!strict typing honest", "madblox-luau-quality"],
  ];
  for (const [prompt, expected] of cases) {
    const selected = selectSkills(skills, prompt);
    assert.ok(selected.length >= 1 && selected.length <= 2, `${expected}: ${selected.length} selected`);
    assert.equal(selected[0]?.skill.name, expected, prompt);
  }
});

test("injection: selected skill text reaches the fake provider via runChatTurn", async () => {
  const { skills } = fixtureSkills();
  const provider = new FakeProvider([{ text: "done", toolCalls: [] }]);
  const gate = new ApprovalGate({ mode: "read_only" });
  const executor: ToolExecutor = async () => "ok";
  const result = await runChatTurn({
    prompt: "Make the door open when touched",
    provider,
    gate,
    executor,
    availableSkills: skills,
  });
  assert.deepEqual(result.selectedSkills, ["alpha-door"]);
  assert.match(provider.inputs[0]?.skillsText ?? "", /alpha-door/);
  assert.match(provider.inputs[0]?.skillsText ?? "", /Debounce/);
  assert.deepEqual(provider.inputs[0]?.skillNames, ["alpha-door"]);

  // Without a catalog, pre-#5 behaviour is unchanged: nothing injected.
  const provider2 = new FakeProvider([{ text: "done", toolCalls: [] }]);
  const result2 = await runChatTurn({ prompt: "Make the door open", provider: provider2, gate, executor });
  assert.deepEqual(result2.selectedSkills, []);
  assert.equal(provider2.inputs[0]?.skillsText, undefined);
});

test("injection: API provider puts skillsText in the system message", async () => {
  let capturedBody = "";
  const fetchImpl: FetchLike = async (_url, init) => {
    capturedBody = init.body ?? "";
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "ok" } }] }) };
  };
  const provider = new OpenAiCompatibleProvider({ baseUrl: "http://127.0.0.1:9/v1", model: "m", fetchImpl });
  const routed = routeSkillsForPrompt("Make the door open when touched", fixtureSkills().skills);
  await provider.proposeTurn({
    prompt: "Make the door open when touched",
    contextText: "ctx",
    selectionRefs: [],
    availableTools: [],
    skillsText: routed.skillsText,
    skillNames: routed.selectedNames,
  });
  assert.match(capturedBody, /alpha-door/);
  assert.match(capturedBody, /Debounce/);
});

test("injection: spawn-CLI provider carries skillsText in the turn payload", async () => {
  let stdin = "";
  const provider = new SpawnCliProvider({
    kind: "claude_code",
    runner: async (_cmd, _args, input) => {
      stdin = input;
      return { exitCode: 0, stdout: JSON.stringify({ text: "ok", toolCalls: [] }), stderr: "" };
    },
  });
  await provider.proposeTurn({
    prompt: "touch door",
    contextText: "",
    selectionRefs: [],
    availableTools: [],
    skillsText: "### Skill: alpha-door\n\nDebounce body",
    skillNames: ["alpha-door"],
  });
  const payload = JSON.parse(stdin) as { skillsText?: string; skills?: string[] };
  assert.match(payload.skillsText ?? "", /alpha-door/);
  assert.deepEqual(payload.skills, ["alpha-door"]);
});

test("installer: idempotent, never overwrites divergent user files", () => {
  const home = mkdtempSync(join(tmpdir(), "madblox-skills-home-"));
  try {
    const { skills } = fixtureSkills();
    const first = installSkills({ skills, homeDir: home });
    assert.ok(first.records.length > 0);
    assert.ok(first.records.every((r) => r.outcome === "installed"), JSON.stringify(first.records));
    const dest = join(home, ".claude", "skills", "alpha-door", "SKILL.md");
    const original = readFileSync(dest, "utf8");
    assert.match(original, /alpha-door/);
    // Codex target installed too.
    assert.match(readFileSync(join(home, ".codex", "skills", "alpha-door", "SKILL.md"), "utf8"), /alpha-door/);

    const second = installSkills({ skills, homeDir: home });
    assert.ok(second.records.every((r) => r.outcome === "skipped-identical"), JSON.stringify(second.records));
    assert.equal(second.diagnostics.length, 0);

    // Diverge the user's copy: installer must refuse and report, not overwrite.
    writeFileSync(dest, "user edited version\n");
    const third = installSkills({ skills, homeDir: home });
    const conflict = third.records.find((r) => r.skill === "alpha-door" && r.target === "claude");
    assert.equal(conflict?.outcome, "conflict");
    assert.ok(third.diagnostics.some((d) => d.code === "SKILL_INSTALL_CONFLICT"));
    assert.equal(readFileSync(dest, "utf8"), "user edited version\n");

    // Explicit overwrite replaces it.
    const fourth = installSkills({ skills, homeDir: home, overwrite: true });
    assert.equal(fourth.records.find((r) => r.skill === "alpha-door" && r.target === "claude")?.outcome, "updated");
    assert.equal(readFileSync(dest, "utf8"), original);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installer: bundled pack installs all four madblox skills", () => {
  const home = mkdtempSync(join(tmpdir(), "madblox-skills-pack-"));
  try {
    const result = installBundledPack({ homeDir: home });
    const installed = new Set(result.records.filter((r) => r.outcome === "installed").map((r) => r.skill));
    for (const name of ["madblox-luau-quality", "madblox-playtest-debug", "madblox-rojo-project", "madblox-studio-loop"]) {
      assert.ok(installed.has(name), name);
      assert.match(readFileSync(join(home, ".claude", "skills", name, "SKILL.md"), "utf8"), new RegExp(name));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
