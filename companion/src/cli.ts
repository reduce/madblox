import { StudioMcpBroker } from "./broker";
import { probeHost, STUDIO_MCP_PATH_ENV } from "./diagnostics";

/**
 * Headless entry point: probe the host, spawn Studio MCP (if present),
 * list sessions and tools, print everything, and exit. No GUI, no
 * server, no hang: if Studio/the helper is missing this prints the
 * actionable diagnostics and exits 2 immediately.
 *
 * Env overrides:
 *   MADBLOX_STUDIO_MCP_PATH  helper binary path (see diagnostics.ts)
 *   MADBLOX_STUDIO_MCP_CMD   helper command line (path + args, whitespace split)
 *   MADBLOX_BROKER_TIMEOUT_MS  per-request timeout (default 5000)
 */

function printDiagnostics(broker: StudioMcpBroker): void {
  for (const d of broker.diagnostics()) {
    console.log(`${d.severity.toUpperCase()} ${d.code} ${d.message}`);
    console.log(`  hint: ${d.hint}`);
  }
}

async function main(): Promise<number> {
  const timeoutRaw = Number(process.env.MADBLOX_BROKER_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined;

  const cmdLine = process.env.MADBLOX_STUDIO_MCP_CMD;
  let command: string | undefined;
  let args: string[] = [];
  if (cmdLine && cmdLine.trim().length > 0) {
    const parts = cmdLine.trim().split(/\s+/);
    command = parts[0];
    args = parts.slice(1);
  }

  const probe = probeHost(process.env);
  console.log(`platform: ${probe.platform}`);
  console.log(`helper: ${probe.helperPath ?? "(none documented for this platform)"}`);
  if (probe.overridePath) {
    console.log(`${STUDIO_MCP_PATH_ENV}: ${probe.overridePath}`);
  }

  const broker = new StudioMcpBroker({
    ...(command ? { command, args } : {}),
    ...(timeoutMs ? { requestTimeoutMs: timeoutMs } : {}),
  });
  try {
    await broker.start();
    if (broker.state !== "ready") {
      printDiagnostics(broker);
      return 2;
    }

    const sessions = await broker.refreshSessions().catch(() => broker.registry.list());
    console.log(`\nsessions (${sessions.length}):`);
    for (const s of sessions) {
      const marker = broker.registry.selectedId() === s.studioId ? " *selected*" : "";
      console.log(`  ${s.studioId}  ${s.name}${marker}`);
    }

    const tools = await broker.listTools().catch(() => []);
    console.log(`\ntools (${tools.length}):`);
    for (const t of tools) {
      console.log(`  ${t.name}${t.description ? ` - ${t.description}` : ""}`);
    }

    console.log("\ndiagnostics:");
    printDiagnostics(broker);
    return 0;
  } finally {
    await broker.stop();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
