import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { BrokerNotReadyError, DEFAULT_TIMEOUT_MS, parseBrokerTimeoutMs, StudioMcpBroker } from "./broker";
import { parseCommandLine } from "./commandLine";
import { startBrokerHttpServer, studioInsertAsset, type BrokerHttpHandle } from "./httpServer";
import { BlenderSidecar } from "./blender/sidecar";
import { StudioOpenCloudTransport } from "./assets/openCloud";
import { AnimationJobService } from "./animation/job";
import type { Diagnostic } from "./diagnostics";
import { ApprovalGate, parseApprovalMode, type ApprovalCallback, type ApprovalRequest } from "./approvals";
import { runChatTurn } from "./chatTurn";
import { providerFromEnv, providerNotConfiguredDiagnostic } from "./providers";

/**
 * Electron main process (the only GUI-coupled module; all broker logic
 * lives in GUI-free modules and is tested headlessly).
 *
 * Starts the broker, exposes it to MCP clients over loopback HTTP
 * (127.0.0.1 only, MADBLOX_BROKER_PORT, default 43117), and serves the
 * minimal renderer (session picker + diagnostics + tool list +
 * Explorer tree + chat + approval prompt, issue #3) over IPC.
 */

const DEFAULT_PORT = 43117;

function brokerFromEnv(): { broker: StudioMcpBroker; diagnostics: Diagnostic[] } {
  const parsedTimeout = parseBrokerTimeoutMs(process.env.MADBLOX_BROKER_TIMEOUT_MS);
  const timeoutOpt = parsedTimeout.timeoutMs ? { requestTimeoutMs: parsedTimeout.timeoutMs } : {};
  const diagnostics: Diagnostic[] = parsedTimeout.diagnostic ? [parsedTimeout.diagnostic] : [];
  const cmdLine = process.env.MADBLOX_STUDIO_MCP_CMD;
  if (cmdLine && cmdLine.trim().length > 0) {
    const parsed = parseCommandLine(cmdLine);
    if (parsed.error || parsed.parts.length === 0) {
      diagnostics.push({
        code: "MADBLOX_STUDIO_MCP_CMD_PARSE_FAILED",
        severity: "error",
        message: `MADBLOX_STUDIO_MCP_CMD could not be parsed: ${parsed.error ?? "no command produced"}`,
        hint: "Fix the quoting in MADBLOX_STUDIO_MCP_CMD (quote paths containing spaces), or prefer MADBLOX_STUDIO_MCP_PATH for a spaced helper path.",
      });
      return { broker: new StudioMcpBroker({ ...timeoutOpt }), diagnostics };
    }
    return {
      broker: new StudioMcpBroker({ command: parsed.parts[0], args: parsed.parts.slice(1), ...timeoutOpt }),
      diagnostics,
    };
  }
  return { broker: new StudioMcpBroker({ ...timeoutOpt }), diagnostics };
}

function requestedPort(): number {
  return parseRequestedPort().port;
}

function parseRequestedPort(): { port: number; diagnostic: Diagnostic | null } {
  const raw = process.env.MADBLOX_BROKER_PORT;
  if (raw === undefined) {
    return { port: DEFAULT_PORT, diagnostic: null };
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed);
    if (port >= 0 && !(port > 65535)) {
      return { port, diagnostic: null };
    }
  }
  return {
    port: DEFAULT_PORT,
    diagnostic: {
      code: "PORT_INVALID",
      severity: "error",
      message: `MADBLOX_BROKER_PORT "${raw}" is not a valid port (expected an integer 0-65535).`,
      hint: "Unset MADBLOX_BROKER_PORT for the default 43117, or set it to an integer 0-65535 that is already free, then restart the companion.",
    },
  };
}

let broker: StudioMcpBroker | null = null;
let httpHandle: BrokerHttpHandle | null = null;
let extraDiagnostics: Diagnostic[] = [];
let mainWindow: BrowserWindow | null = null;
let gate: ApprovalGate | null = null;
const pendingApprovals = new Map<string, PendingApproval>();
let approvalSeq = 0;
interface PendingApproval {
  id: string;
  request: ApprovalRequest;
  resolve: (allowed: boolean) => void;
  timer?: NodeJS.Timeout;
}
let activeApproval: PendingApproval | null = null;
const approvalQueue: PendingApproval[] = [];

function pumpApprovals(): void {
  if (activeApproval || approvalQueue.length === 0 || !mainWindow) return;
  const pending = approvalQueue.shift() as PendingApproval;
  activeApproval = pending;
  pendingApprovals.set(pending.id, pending);
  mainWindow.webContents.send("chat:approval-request", {
    id: pending.id,
    toolName: pending.request.toolName,
    toolClass: pending.request.toolClass,
    summary: pending.request.summary ?? "",
    timeoutMs: pending.request.timeoutMs,
  });
  pending.timer = setTimeout(function () {
    expireApproval(pending.id);
  }, pending.request.timeoutMs + 1000);
}

function expireApproval(id: string): void {
  if (!activeApproval || activeApproval.id !== id) return;
  const pending = activeApproval;
  activeApproval = null;
  pendingApprovals.delete(id);
  pending.resolve(false);
  pumpApprovals();
}

const requestApprovalFromRenderer: ApprovalCallback = (request) =>
  new Promise(function (resolve) {
    if (!mainWindow) {
      resolve(false);
      return;
    }
    const id = String(++approvalSeq);
    approvalQueue.push({ id, request, resolve });
    pumpApprovals();
  });

function withExtra(diagnostics: Diagnostic[]): Diagnostic[] {
  return [...diagnostics, ...extraDiagnostics];
}

async function refreshSnapshot(): Promise<Record<string, unknown>> {
  const active = broker as StudioMcpBroker;
  let tools: unknown = [];
  let toolsError: string | null = null;
  try {
    // DS-3: sessions + tools under one outer deadline in the broker.
    const refreshed = await active.refreshAll();
    tools = refreshed.tools;
  } catch (error) {
    // Diagnostics (in the snapshot) carry the actionable reason; the
    // registry keeps whatever sessions the first leg managed to load.
    toolsError = error instanceof Error ? error.message : String(error);
  }
  return {
    state: active.state,
    helperPath: active.helperPath(),
    port: httpHandle?.port ?? null,
    diagnostics: withExtra(active.diagnostics()),
    sessions: active.registry.list(),
    selectedStudioId: active.registry.selectedId(),
    approvalMode: gate?.mode ?? null,
    tools,
    toolsError,
  };
}

function registerIpc(): void {
  ipcMain.handle("broker:diagnostics", () => {
    const active = broker as StudioMcpBroker;
    return {
      state: active.state,
      helperPath: active.helperPath(),
      port: httpHandle?.port ?? null,
      diagnostics: withExtra(active.diagnostics()),
    };
  });
  ipcMain.handle("broker:sessions", async () => {
    const active = broker as StudioMcpBroker;
    try {
      await active.refreshSessions();
    } catch {
      // Snapshot diagnostics explain; never surface a bare exception.
    }
    return {
      sessions: active.registry.list(),
      selectedStudioId: active.registry.selectedId(),
      diagnostics: withExtra(active.diagnostics()),
    };
  });
  ipcMain.handle("broker:tools", async () => {
    const active = broker as StudioMcpBroker;
    try {
      return { tools: await active.listTools(true), diagnostics: withExtra(active.diagnostics()) };
    } catch (error) {
      return {
        tools: [],
        diagnostics: withExtra(active.diagnostics()),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  ipcMain.handle("broker:select", (_event, studioId: unknown) => {
    const active = broker as StudioMcpBroker;
    const trimmedStudioId = typeof studioId === "string" ? studioId.trim() : studioId;
    if (typeof trimmedStudioId !== "string" || !active.selectSession(trimmedStudioId)) {
      return {
        ok: false,
        selectedStudioId: active.registry.selectedId(),
        diagnostics: withExtra([
          ...active.diagnostics(),
          {
            code: "UNKNOWN_STUDIO_ID",
            severity: "error" as const,
            message: `No open Studio session with studio_id "${String(trimmedStudioId)}".`,
            hint: "Refresh sessions and pick a listed studio_id; never guess an id.",
          },
        ]),
      };
    }
    return {
      ok: true,
      selectedStudioId: active.registry.selectedId(),
      session: active.registry.selected(),
      diagnostics: withExtra(active.diagnostics()),
    };
  });
  ipcMain.handle("broker:refresh", () => refreshSnapshot());
  ipcMain.handle("chat:set-mode", (_event, modeRaw: unknown) => {
    const mode = parseApprovalMode(
      typeof modeRaw === "string" ? modeRaw : undefined,
      gate?.mode ?? "read_only",
    );
    gate?.setMode(mode);
    return { ok: true, approvalMode: gate?.mode ?? null };
  });
  ipcMain.handle("chat:approval-decision", (_event, id: unknown, allowed: unknown) => {
    const pending = typeof id === "string" ? pendingApprovals.get(id) : undefined;
    if (!pending || !activeApproval || activeApproval.id !== pending.id) {
      const diagnostic: Diagnostic = {
        code: "APPROVAL_STALE_OR_UNKNOWN",
        severity: "error",
        message: `Approval decision refused: prompt "${String(id)}" is stale or unknown (already decided, timed out, or never shown); the decision was not applied.`,
        hint: "Decide the prompt currently on screen; if it timed out denied, re-propose the tool call and approve the fresh prompt.",
      };
      return { ok: false, code: diagnostic.code, diagnostic, diagnostics: [diagnostic] };
    }
    activeApproval = null;
    pendingApprovals.delete(pending.id);
    clearTimeout(pending.timer);
    pending.resolve(allowed === true);
    pumpApprovals();
    return { ok: true, applied: true };
  });
  ipcMain.handle("explorer:tree", async () => {
    const active = broker as StudioMcpBroker;
    const studioId = active.registry.selectedId();
    try {
      const tree = await active.callTool("search_game_tree", studioId ? { studio_id: studioId } : {});
      return { tree, diagnostics: withExtra(active.diagnostics()) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        tree: null,
        diagnostics: withExtra([
          ...active.diagnostics(),
          {
            code: "EXPLORER_TREE_FAILED",
            severity: "error" as const,
            message: `Could not load the Explorer tree: ${detail}`,
            hint: "Open a place in Studio, enable it as an MCP server, pick its session above, then refresh the tree.",
          },
        ]),
      };
    }
  });
  ipcMain.handle("chat:send", async (_event, payload: unknown) => {
    const active = broker as StudioMcpBroker;
    const rec = payload !== null && typeof payload === "object" ? (payload as { [key: string]: unknown }) : {};
    const prompt = typeof rec.prompt === "string" ? rec.prompt : "";
    const rawSelection = Array.isArray(rec.selection) ? rec.selection : [];
    const selection: { ref: string; className?: string }[] = [];
    for (const item of rawSelection) {
      if (item === null || typeof item !== "object") continue;
      const entry = item as { [key: string]: unknown };
      const ref = typeof entry.ref === "string" ? entry.ref : typeof entry.path === "string" ? entry.path : "";
      if (!ref) continue;
      selection.push({ ref, ...(typeof entry.className === "string" ? { className: entry.className } : {}) });
    }
    const provider = providerFromEnv();
    if (!provider || !gate) {
      return { providerText: "", steps: [], diagnostics: [providerNotConfiguredDiagnostic()] };
    }
    let availableTools: string[];
    try {
      availableTools = (await active.listTools()).map((t) => t.name);
    } catch (error) {
      const cause = error instanceof BrokerNotReadyError
        ? error.diagnostic
        : {
            code: "TOOLS_LIST_FAILED",
            severity: "error" as const,
            message: `Could not list Studio MCP tools (${error instanceof Error ? error.message : String(error)}).`,
            hint: "Check Studio MCP is running with a place open, then refresh the broker and resend.",
          };
      return {
        providerText: "",
        steps: [],
        diagnostics: [
          {
            ...cause,
            message: `Chat turn was not run: running it tool-less would mislead. ${cause.message}`,
            hint: `${cause.hint} Refresh broker diagnostics, fix the cause above, then resend your prompt.`,
          },
          ...withExtra(active.diagnostics()),
        ],
      };
    }
    const studioId = active.registry.selectedId();
    return runChatTurn({
      prompt,
      selection,
      provider,
      gate,
      executor: (name, args) => active.callTool(name, args),
      availableTools,
      ...(studioId ? { studioId } : {}),
    });
  });
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 720,
    height: 640,
    title: "madblox companion",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
    for (const pending of [...pendingApprovals.values(), ...approvalQueue]) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    pendingApprovals.clear();
    approvalQueue.length = 0;
    activeApproval = null;
    pumpApprovals();
  });
  const rendererPath = join(__dirname, "..", "..", "renderer", "index.html");
  win.loadFile(rendererPath).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`madblox companion failed to load renderer (${rendererPath}): ${detail}`);
    try {
      dialog.showErrorBox(
        "madblox companion failed to load",
        `The companion window could not load its renderer.\n\nFile: ${rendererPath}\nError: ${detail}\n\nReinstall/rebuild the companion, then relaunch.`,
      );
    } catch {
      // Dialog unavailable (headless/no display); the log line above stands.
    }
  });
  return win;
}

async function startBrokerStack(): Promise<void> {
  const portDiagnostic = parseRequestedPort().diagnostic;
  if (portDiagnostic) {
    extraDiagnostics = [...extraDiagnostics, portDiagnostic];
  }
  const brokerStack = brokerFromEnv();
  broker = brokerStack.broker;
  if (brokerStack.diagnostics.length > 0) {
    extraDiagnostics = [...extraDiagnostics, ...brokerStack.diagnostics];
  }
  await broker.start();
  const activeBroker = broker;
  try {
    gate = new ApprovalGate({
      mode: parseApprovalMode(process.env.MADBLOX_APPROVAL_MODE),
      approve: requestApprovalFromRenderer,
    });
    // Animation service (#25): built here from the SAME Blender sidecar
    // and Open Cloud transport handed to the HTTP server below as
    // `blender` / `openCloud`, so /animation/*, /assets/* and
    // /blender/health share one sidecar supervision and the one gate
    // above — no second sidecar process. The service builds its own
    // asset pipeline WITHOUT a place inserter, so insertion waits for
    // the post-generation visual audit; `placeAsset` (the same shared
    // studioInsertAsset the server uses for /assets) runs only after
    // audit approval. Audit frames come from the default
    // ScreenshotAuditCapture over the broker executor (read-class).
    const blender = new BlenderSidecar();
    const openCloud = new StudioOpenCloudTransport(
      (name, args) => activeBroker.callTool(name, args),
      () => activeBroker.registry.selectedId() ?? undefined,
    );
    const animation = new AnimationJobService({
      gate,
      sidecar: blender,
      openCloud,
      executor: (name, args) => activeBroker.callTool(name, args),
      placeAsset: studioInsertAsset(activeBroker),
    });
    httpHandle = await startBrokerHttpServer(activeBroker, {
      port: requestedPort(),
      host: "127.0.0.1",
      gate,
      blender,
      openCloud,
      animation,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const inUse = /EADDRINUSE/i.test(message);
    extraDiagnostics = [
      ...extraDiagnostics,
      {
        code: inUse ? "PORT_IN_USE" : "HTTP_START_FAILED",
        severity: "error",
        message: inUse
          ? `Loopback port ${requestedPort()} is already in use - another companion (or app) may already be running.`
          : `Could not start the loopback HTTP bridge: ${message}`,
        hint: inUse
          ? "Close the other companion instance, or restart with MADBLOX_BROKER_PORT set to a free port. The in-window picker over IPC still works."
          : "Check the port (MADBLOX_BROKER_PORT) and restart the companion. The in-window picker over IPC still works.",
      },
    ];
  }
  registerIpc();
}

app.whenReady().then(
  async () => {
    try {
      await startBrokerStack();
      createWindow();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error("madblox companion failed to start:", error);
      try {
        dialog.showErrorBox(
          "madblox companion failed to start",
          `Startup failed: ${detail}\n\nCheck the companion log, then relaunch.`,
        );
      } catch {
        // Dialog unavailable; the log line above stands.
      }
      app.quit();
      return;
    }
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  },
  (error: unknown) => {
    console.error("madblox companion failed to start:", error);
    try {
      dialog.showErrorBox(
        "madblox companion failed to start",
        `Startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } catch {
      // Dialog unavailable; the log line above stands.
    }
    app.quit();
  },
);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

let quitCleanupDone = false;
app.on("before-quit", (event) => {
  if (quitCleanupDone || (!httpHandle && !broker)) {
    return;
  }
  // DS-2: hold quit until cleanup settles, but never past the bound —
  // on expiry quit anyway and say so, instead of hanging the app.
  event.preventDefault();
  void (async () => {
    const cleanup = (async () => {
      if (httpHandle) {
        await httpHandle.close().catch(() => undefined);
        httpHandle = null;
      }
      if (broker) {
        await broker.stop().catch(() => undefined);
        broker = null;
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    const expired = await Promise.race([
      cleanup.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), DEFAULT_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (expired) {
      console.error(
        `[madblox] quit cleanup did not finish within ${DEFAULT_TIMEOUT_MS}ms; quitting anyway (a wedged helper/socket may be orphaned).`,
      );
    }
    quitCleanupDone = true;
    app.quit();
  })();
});
