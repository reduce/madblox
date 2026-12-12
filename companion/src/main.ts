import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { StudioMcpBroker } from "./broker";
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

function brokerFromEnv(): StudioMcpBroker {
  const cmdLine = process.env.MADBLOX_STUDIO_MCP_CMD;
  if (cmdLine && cmdLine.trim().length > 0) {
    const parts = cmdLine.trim().split(/\s+/);
    return new StudioMcpBroker({ command: parts[0], args: parts.slice(1) });
  }
  return new StudioMcpBroker();
}

function requestedPort(): number {
  const raw = Number(process.env.MADBLOX_BROKER_PORT);
  return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : DEFAULT_PORT;
}

let broker: StudioMcpBroker | null = null;
let httpHandle: BrokerHttpHandle | null = null;
let extraDiagnostics: Diagnostic[] = [];
let mainWindow: BrowserWindow | null = null;
let gate: ApprovalGate | null = null;
const pendingApprovals = new Map();
let approvalSeq = 0;

const requestApprovalFromRenderer: ApprovalCallback = (request) => {
  if (!mainWindow) {
    return Promise.resolve(false);
  }
  const id = String(++approvalSeq);
  return new Promise(function (resolve) {
    pendingApprovals.set(id, resolve);
    mainWindow?.webContents.send("chat:approval-request", {
      id,
      toolName: request.toolName,
      toolClass: request.toolClass,
      summary: request.summary ?? "",
      timeoutMs: request.timeoutMs,
    });
    setTimeout(function () {
      if (pendingApprovals.delete(id)) {
        resolve(false);
      }
    }, request.timeoutMs + 1000);
  });
};

function withExtra(diagnostics: Diagnostic[]): Diagnostic[] {
  return [...diagnostics, ...extraDiagnostics];
}

async function refreshSnapshot(): Promise<Record<string, unknown>> {
  const active = broker as StudioMcpBroker;
  let tools: unknown = [];
  let toolsError: string | null = null;
  try {
    await active.refreshSessions();
  } catch {
    // Diagnostics (in the snapshot) carry the actionable reason.
  }
  try {
    tools = await active.listTools(true);
  } catch (error) {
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
    if (typeof studioId !== "string" || !active.selectSession(studioId)) {
      return {
        ok: false,
        selectedStudioId: active.registry.selectedId(),
        diagnostics: withExtra([
          ...active.diagnostics(),
          {
            code: "UNKNOWN_STUDIO_ID",
            severity: "error" as const,
            message: `No open Studio session with studio_id "${String(studioId)}".`,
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
    if (typeof id === "string") {
      const resolvePending = pendingApprovals.get(id);
      if (resolvePending) {
        pendingApprovals.delete(id);
        resolvePending(allowed === true);
      }
    }
    return { ok: true };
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
    let availableTools: string[] = [];
    try {
      availableTools = (await active.listTools()).map((t) => t.name);
    } catch {
      availableTools = [];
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
    for (const resolvePending of pendingApprovals.values()) {
      resolvePending(false);
    }
    pendingApprovals.clear();
  });
  void win.loadFile(join(__dirname, "..", "..", "renderer", "index.html"));
  return win;
}

async function startBrokerStack(): Promise<void> {
  broker = brokerFromEnv();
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
    await startBrokerStack();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  },
  (error: unknown) => {
    console.error("madblox companion failed to start:", error);
  },
);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  void (async () => {
    if (httpHandle) {
      await httpHandle.close().catch(() => undefined);
      httpHandle = null;
    }
    if (broker) {
      await broker.stop().catch(() => undefined);
      broker = null;
    }
  })();
});
