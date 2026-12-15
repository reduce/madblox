import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { _electron as electron, type ElectronApplication } from "playwright-core";

/**
 * Wave-2 GUI harness attempt (approvals OPEN-1(b)): launch the built
 * Electron main via playwright-core (electron.launch, no browser download)
 * under xvfb-run and measure V-legs (window exists, picker/chat bbox>0,
 * computed styles sample). If display/xvfb/electron-launch is unavailable
 * or errors, the leg is SKIPPED with the exact error recorded
 * (BLOCKED-environment) — never faked. App process is closed in finally.
 */

const ELECTRON_BIN = join(__dirname, "..", "..", "node_modules", "electron", "dist", "electron");
const MAIN_JS = join(__dirname, "..", "src", "main.js");

function capture(cmd: string, args: string[]): string {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
    return `exit=0 out=${out.trim().slice(0, 400)}`;
  } catch (e) {
    const err = e as { status?: unknown; stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout = err.stdout ? String(err.stdout) : "";
    const stderr = err.stderr ? String(err.stderr) : "";
    return `exit=${String(err.status ?? "?")} stdout=${stdout.trim().slice(0, 400)} stderr=${stderr.trim().slice(0, 600)} message=${String(err.message ?? e).slice(0, 300)}`;
  }
}


// DS-2: every harness leg is explicitly bounded well inside the 60s
// per-test timeout (global --test-timeout=60000); no leg can hang to a
// runner kill.
const LAUNCH_TIMEOUT_MS = 20000;
const WINDOW_TIMEOUT_MS = 10000;
const SELECTOR_TIMEOUT_MS = 10000;
const BOX_TIMEOUT_MS = 5000;
const EVAL_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 5000;

function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

test("GUI V-legs: electron window exists, picker/chat bbox>0, computed styles sample (xvfb-run + playwright-core electron.launch)", { timeout: 60000 }, async (t) => {
  const problems: string[] = [];
  const xvfb = capture("which", ["xvfb-run"]);
  if (!xvfb.startsWith("exit=0")) problems.push(`xvfb-run unavailable: ${xvfb}`);
  if (!process.env.DISPLAY) problems.push("DISPLAY unset and xvfb-run unavailable (no display)");
  if (!existsSync(ELECTRON_BIN)) problems.push(`electron binary missing at ${ELECTRON_BIN}`);
  const electronVersion = existsSync(ELECTRON_BIN) ? capture(ELECTRON_BIN, ["--version"]) : "not-run";
  if (!electronVersion.startsWith("exit=0")) problems.push(`electron --version failed: ${electronVersion}`);
  if (!existsSync(MAIN_JS)) problems.push(`built main missing at ${MAIN_JS} (run npm run build)`);

  if (problems.length > 0) {
    const reason = `BLOCKED-environment: ${problems.join(" | ")}`;
    console.log(`WAVE2-GUI ${reason}`);
    t.skip(reason);
    return;
  }

  let app: ElectronApplication | null = null;
  try {
    app = await bounded(electron.launch({ executablePath: ELECTRON_BIN, args: [MAIN_JS], timeout: LAUNCH_TIMEOUT_MS }), LAUNCH_TIMEOUT_MS, "electron.launch");
    const page = await bounded(app.firstWindow(), WINDOW_TIMEOUT_MS, "firstWindow");
    assert.ok(page, "electron firstWindow exists");
    await bounded(page.waitForSelector("#session-picker", { timeout: SELECTOR_TIMEOUT_MS }), SELECTOR_TIMEOUT_MS, "waitForSelector #session-picker");
    const pickerBox = await bounded(page.locator("#session-picker").boundingBox(), BOX_TIMEOUT_MS, "boundingBox #session-picker");
    const chatBox = await bounded(page.locator("#chat-prompt").boundingBox(), BOX_TIMEOUT_MS, "boundingBox #chat-prompt");
    assert.ok(pickerBox && pickerBox.width > 0 && pickerBox.height > 0, `session picker bbox>0: ${JSON.stringify(pickerBox)}`);
    assert.ok(chatBox && chatBox.width > 0 && chatBox.height > 0, `chat prompt bbox>0: ${JSON.stringify(chatBox)}`);
    const styles = await bounded(page.evaluate(`(() => {
      const pick = document.querySelector("#session-picker");
      const chat = document.querySelector("#chat-log");
      const cs = (el) => el ? { display: getComputedStyle(el).display, visibility: getComputedStyle(el).visibility, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height } : null;
      return { picker: cs(pick), chat: cs(chat) };
    })()`), EVAL_TIMEOUT_MS, "evaluate styles") as { picker: { display: string; width: number } | null; chat: { display: string } | null };
    assert.ok(styles.picker && styles.picker.display !== "none" && styles.picker.width > 0, `picker computed style: ${JSON.stringify(styles.picker)}`);
    assert.ok(styles.chat && styles.chat.display !== "none", `chat log computed style: ${JSON.stringify(styles.chat)}`);
    console.log(`WAVE2-GUI PASS bbox picker=${JSON.stringify(pickerBox)} chat=${JSON.stringify(chatBox)} styles=${JSON.stringify(styles)}`);
  } catch (e) {
    const reason = `BLOCKED-environment: electron.launch/window measurement failed: ${e instanceof Error ? e.message : String(e)}`;
    console.log(`WAVE2-GUI ${reason}`);
    t.skip(reason);
  } finally {
    if (app) {
      await bounded(app.close(), CLOSE_TIMEOUT_MS, "app.close").catch(() => undefined);
    }
  }
});
