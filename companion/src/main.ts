import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { StudioMcpBroker } from "./broker";
import { startBrokerHttpServer, type BrokerHttpHandle } from "./httpServer";
import type { Diagnostic } from "./diagnostics";

/**
 * Electron main process (the only GUI-coupled module; all broker logic
 * lives in GUI-free modules and is tested headlessly).
 *
 * Starts the broker, exposes it to MCP clients over loopback HTTP
 * (127.0.0.1 only, MADBLOX_BROKER_PORT, default 43117), and serves the
 * minimal renderer (session picker + diagnostics + tool list) over IPC.
 * This slice is list/pick/diagnose only: no chat, no writes, no publish.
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
  });
  void win.loadFile(join(__dirname, "..", "..", "renderer", "index.html"));
  return win;
}

async function startBrokerStack(): Promise<void> {
  broker = brokerFromEnv();
  await broker.start();
  try {
    httpHandle = await startBrokerHttpServer(broker, { port: requestedPort(), host: "127.0.0.1" });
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
