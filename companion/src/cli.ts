import { parseBrokerTimeoutMs, StudioMcpBroker } from "./broker";
import { parseCommandLine } from "./commandLine";
import { probeHost, STUDIO_MCP_PATH_ENV } from "./diagnostics";
import type { McpToolInfo } from "./mcpClient";
import type { StudioSession } from "./sessions";

/**
 * Headless entry point: probe the host, spawn Studio MCP (if present),
 * list sessions and tools, print everything, and exit. No GUI, no
 * server, no hang: if Studio/the helper is missing this prints the
 * actionable diagnostics and exits 2 immediately.
 *
 * Env overrides:
 *   MADBLOX_STUDIO_MCP_PATH  helper binary path (see diagnostics.ts)
 *   MADBLOX_STUDIO_MCP_CMD   helper command line (path + args, quote-aware split; prefer MADBLOX_STUDIO_MCP_PATH for spaced paths)
 *   MADBLOX_BROKER_TIMEOUT_MS  per-request timeout (default 5000)
 */

function printDiagnostics(broker: StudioMcpBroker): void {
  for (const d of broker.diagnostics()) {
    console.log(`${d.severity.toUpperCase()} ${d.code} ${d.message}`);
    console.log(`  hint: ${d.hint}`);
  }
}

async function main(): Promise<number> {
  const parsedTimeout = parseBrokerTimeoutMs(process.env.MADBLOX_BROKER_TIMEOUT_MS);
  if (parsedTimeout.diagnostic) {
    const d = parsedTimeout.diagnostic;
    console.error(`${d.severity.toUpperCase()} ${d.code} ${d.message}`);
    console.error(`  hint: ${d.hint}`);
  }
  const timeoutMs = parsedTimeout.timeoutMs;

  const cmdLine = process.env.MADBLOX_STUDIO_MCP_CMD;
  let command: string | undefined;
  let args: string[] = [];
  if (cmdLine && cmdLine.trim().length > 0) {
    const parsed = parseCommandLine(cmdLine);
    if (parsed.error || parsed.parts.length === 0) {
      console.error(
        `ERROR MADBLOX_STUDIO_MCP_CMD_PARSE_FAILED ${parsed.error ?? "MADBLOX_STUDIO_MCP_CMD produced no command"}`,
      );
      console.error(
        "  hint: Fix the quoting in MADBLOX_STUDIO_MCP_CMD (quote paths containing spaces), or prefer MADBLOX_STUDIO_MCP_PATH for a spaced helper path.",
      );
      return 2;
    }
    command = parsed.parts[0];
    args = parsed.parts.slice(1);
  }

  const probe = probeHost(process.env);
  console.log(`platform: ${probe.platform}`);
  if (probe.overridePath) {
    console.log(`${STUDIO_MCP_PATH_ENV}: ${probe.overridePath}`);
  }

  const broker = new StudioMcpBroker({
    ...(command ? { command, args } : {}),
    ...(timeoutMs ? { requestTimeoutMs: timeoutMs } : {}),
  });
  console.log(`helper: ${broker.helperPath() ?? "(none documented for this platform)"}`);
  try {
    await broker.start();
    if (broker.state !== "ready") {
      printDiagnostics(broker);
      return 2;
    }

    let failed = false;
    let sessions: StudioSession[] = broker.registry.list();
    try {
      sessions = await broker.refreshSessions();
    } catch (error) {
      failed = true;
      sessions = broker.registry.list();
      const cause = error instanceof Error ? error.message : String(error);
      console.error(`sessions: FAILED ${cause}`);
    }
    console.log(`\nsessions (${sessions.length}):`);
    for (const s of sessions) {
      const marker = broker.registry.selectedId() === s.studioId ? " *selected*" : "";
      console.log(`  ${s.studioId}  ${s.name}${marker}`);
    }

    let tools: McpToolInfo[] = [];
    try {
      tools = await broker.listTools();
    } catch (error) {
      failed = true;
      tools = [];
      const cause = error instanceof Error ? error.message : String(error);
      console.error(`tools: FAILED ${cause}`);
    }
    console.log(`\ntools (${tools.length}):`);
    for (const t of tools) {
      console.log(`  ${t.name}${t.description ? ` - ${t.description}` : ""}`);
    }

    console.log("\ndiagnostics:");
    printDiagnostics(broker);
    return failed ? 2 : 0;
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
