import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Host diagnostics for the official Studio MCP helper.
 *
 * Pure and synchronous: probing the filesystem never spawns anything and
 * never blocks on stdio, so a missing Studio/helper is reported as a
 * diagnostic immediately instead of a crash or a hang. Runtime failures
 * (handshake, tool listing) are detected by the broker and mapped onto
 * the same Diagnostic shape (see broker.ts).
 *
 * Official paths (Roblox Creator Hub, "Connect to the Roblox Studio MCP
 * server", https://create.roblox.com/docs/studio/mcp):
 *   macOS:   /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP
 *   Windows: %LOCALAPPDATA%\Roblox\mcp.bat
 * No official Linux helper path is documented (docs/decisions/005), so
 * Linux reports an actionable diagnostic unless MADBLOX_STUDIO_MCP_PATH
 * points at a helper explicitly.
 */

export type DiagnosticSeverity = "ok" | "warn" | "error";

export interface Diagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  hint: string;
  /** Filesystem path the diagnostic refers to, when relevant. */
  path?: string;
}

export interface HostProbe {
  platform: string;
  /** Explicit MADBLOX_STUDIO_MCP_PATH override, when set. */
  overridePath: string | null;
  /** First existing helper candidate, else the primary expected path. */
  helperPath: string | null;
  helperExists: boolean;
  helperExecutable: boolean;
  studioAppPath: string | null;
  studioAppExists: boolean;
  helperMtimeMs?: number;
  studioAppMtimeMs?: number;
}

export const STUDIO_MCP_PATH_ENV = "MADBLOX_STUDIO_MCP_PATH";

export function helperCandidates(
  platform: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP",
      join(homeDir, "Applications/RobloxStudio.app/Contents/MacOS/StudioMCP"),
    ];
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA;
    const candidates: string[] = [];
    if (localAppData) {
      candidates.push(join(localAppData, "Roblox", "mcp.bat"));
    }
    candidates.push(join(homeDir, "AppData/Local/Roblox/mcp.bat"));
    return candidates;
  }
  return [];
}

export function studioAppCandidates(
  platform: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/RobloxStudio.app",
      join(homeDir, "Applications/RobloxStudio.app"),
    ];
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA;
    const candidates: string[] = [];
    if (localAppData) {
      candidates.push(join(localAppData, "Roblox"));
    }
    candidates.push(join(homeDir, "AppData/Local/Roblox"));
    return candidates;
  }
  return [];
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function mtimeMs(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

export function probeHost(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  homeDir: string = homedir(),
): HostProbe {
  const overridePath = env[STUDIO_MCP_PATH_ENV] || null;

  let helperPath: string | null = null;
  let helperExists = false;
  let helperExecutable = false;
  if (overridePath) {
    helperPath = overridePath;
    helperExists = existsSync(overridePath);
    helperExecutable = helperExists && isExecutable(overridePath);
  } else {
    const candidates = helperCandidates(platform, env, homeDir);
    helperPath = candidates[0] ?? null;
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        helperPath = candidate;
        helperExists = true;
        helperExecutable = isExecutable(candidate);
        break;
      }
    }
  }

  let studioAppPath: string | null = null;
  let studioAppExists = false;
  for (const candidate of studioAppCandidates(platform, env, homeDir)) {
    if (studioAppPath === null) {
      studioAppPath = candidate;
    }
    if (existsSync(candidate)) {
      studioAppPath = candidate;
      studioAppExists = true;
      break;
    }
  }

  const probe: HostProbe = {
    platform,
    overridePath,
    helperPath,
    helperExists,
    helperExecutable,
    studioAppPath,
    studioAppExists,
  };
  if (helperPath && helperExists) {
    probe.helperMtimeMs = mtimeMs(helperPath);
  }
  if (studioAppPath && studioAppExists) {
    probe.studioAppMtimeMs = mtimeMs(studioAppPath);
  }
  return probe;
}

/**
 * Diagnostics derivable from the filesystem alone. Each entry carries an
 * actionable hint; none of these require spawning the helper.
 */
export function hostDiagnostics(probe: HostProbe): Diagnostic[] {
  if (probe.helperPath && probe.helperExists && probe.helperExecutable) {
    return [
      {
        code: "OK",
        severity: "ok",
        message: `Studio MCP helper found at ${probe.helperPath}.`,
        hint: "Start the broker, then either open a place in Studio (Assistant > Manage MCP Servers > Enable Studio as MCP server) or pick a session below.",
        path: probe.helperPath,
      },
    ];
  }

  if (probe.helperPath && probe.helperExists && !probe.helperExecutable) {
    return [
      {
        code: "HELPER_NOT_EXECUTABLE",
        severity: "error",
        message: `Studio MCP helper exists but is not executable: ${probe.helperPath}.`,
        hint: "Update or reinstall Roblox Studio (latest) so the helper is restored, then refresh. Re-check the official path at https://create.roblox.com/docs/studio/mcp",
        path: probe.helperPath,
      },
    ];
  }

  const checked = probe.helperPath ?? "(no documented helper path for this platform)";
  if (probe.overridePath) {
    return [
      {
        code: "HELPER_MISSING",
        severity: "error",
        message: `${STUDIO_MCP_PATH_ENV} points at a missing helper: ${probe.overridePath}.`,
        hint: `Fix or unset ${STUDIO_MCP_PATH_ENV}, install Roblox Studio (latest), and check the official helper path at https://create.roblox.com/docs/studio/mcp`,
        path: probe.overridePath,
      },
    ];
  }

  if (probe.studioAppExists && probe.studioAppPath) {
    return [
      {
        code: "HELPER_MISSING",
        severity: "error",
        message: `Roblox Studio was found at ${probe.studioAppPath}, but no Studio MCP helper exists (checked: ${checked}).`,
        hint: "Update/reinstall the latest Roblox Studio - the helper may have moved in an update - then enable Studio as MCP server (Assistant > Manage MCP Servers) and refresh.",
        path: probe.studioAppPath,
      },
    ];
  }

  if (probe.platform !== "darwin" && probe.platform !== "win32") {
    return [
      {
        code: "HELPER_MISSING",
        severity: "error",
        message: `No official Studio MCP helper path is documented for platform "${probe.platform}" (checked: ${checked}).`,
        hint: `Install Roblox Studio via a supported route, or set ${STUDIO_MCP_PATH_ENV} to a StudioMCP binary if you have one, then refresh. See docs/decisions/005-first-platform.md.`,
      },
    ];
  }

  return [
    {
      code: "STUDIO_MISSING",
      severity: "error",
      message: "Roblox Studio does not appear to be installed on this machine.",
      hint: `Install the latest Roblox Studio, open a place, enable Studio as MCP server (Assistant > Manage MCP Servers > Enable Studio as MCP server), then refresh. Helper path checked: ${checked}.`,
      ...(probe.helperPath ? { path: probe.helperPath } : {}),
    },
  ];
}
