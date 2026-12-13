import { accessSync, constants, statSync } from "node:fs";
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
  /** Non-ENOENT errno (EACCES/ELOOP/...) when probing the helper path. */
  helperProbeError?: string;
  /** Non-ENOENT errno (EACCES/ELOOP/...) when probing the Studio app path. */
  studioProbeError?: string;
  /** Errno from a failed X_OK access on a statted helper file (e.g. EACCES). */
  helperAccessError?: string;
  /** True when the helper file changed identity between stat and re-stat. */
  helperChangedDuringProbe?: boolean;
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

/** errno code from a thrown fs error, when it carries one. */
export function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return undefined;
}

interface PathProbe {
  exists: boolean;
  executable: boolean;
  /** Non-ENOENT errno when the path could not be probed (EACCES, ELOOP, ...). */
  errorCode?: string;
  /** Errno from a failed X_OK access on a successfully statted file. */
  accessErrorCode?: string;
  /** True when file identity changed between stat and the post-access re-stat. */
  changedDuringProbe?: boolean;
}

function probePath(path: string): PathProbe {
  let before;
  try {
    before = statSync(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code && code !== "ENOENT") {
      return { exists: false, executable: false, errorCode: code };
    }
    return { exists: false, executable: false };
  }
  if (!before.isFile()) return { exists: true, executable: false };
  let accessErrorCode: string | undefined;
  try {
    accessSync(path, constants.X_OK);
  } catch (error) {
    accessErrorCode = errnoCode(error);
  }
  try {
    const after = statSync(path);
    if (
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs ||
      after.size !== before.size
    ) {
      return { exists: true, executable: false, changedDuringProbe: true, ...(accessErrorCode ? { accessErrorCode } : {}) };
    }
  } catch {
    return { exists: true, executable: false, changedDuringProbe: true, ...(accessErrorCode ? { accessErrorCode } : {}) };
  }
  if (accessErrorCode) {
    return { exists: true, executable: false, accessErrorCode };
  }
  return { exists: true, executable: true };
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
  const overrideRaw = env[STUDIO_MCP_PATH_ENV];
  const overridePath = overrideRaw && overrideRaw.trim().length > 0 ? overrideRaw.trim() : null;

  let helperPath: string | null = null;
  let helperExists = false;
  let helperExecutable = false;
  let helperProbeError: string | undefined;
  let helperAccessError: string | undefined;
  let helperChangedDuringProbe = false;
  if (overridePath) {
    helperPath = overridePath;
    const probed = probePath(overridePath);
    helperExists = probed.exists;
    helperExecutable = probed.executable;
    helperProbeError = probed.errorCode;
    helperAccessError = probed.accessErrorCode;
    helperChangedDuringProbe = probed.changedDuringProbe === true;
  } else {
    const candidates = helperCandidates(platform, env, homeDir);
    helperPath = candidates[0] ?? null;
    for (const candidate of candidates) {
      const probed = probePath(candidate);
      if (probed.exists) {
        helperPath = candidate;
        helperExists = true;
        helperExecutable = probed.executable;
        helperProbeError = probed.errorCode;
        helperAccessError = probed.accessErrorCode;
        helperChangedDuringProbe = probed.changedDuringProbe === true;
        break;
      }
      if (probed.errorCode && !helperProbeError) {
        helperPath = candidate;
        helperProbeError = probed.errorCode;
      }
    }
  }

  let studioAppPath: string | null = null;
  let studioAppExists = false;
  let studioProbeError: string | undefined;
  for (const candidate of studioAppCandidates(platform, env, homeDir)) {
    if (studioAppPath === null) {
      studioAppPath = candidate;
    }
    const probed = probePath(candidate);
    if (probed.exists) {
      studioAppPath = candidate;
      studioAppExists = true;
      studioProbeError = probed.errorCode;
      break;
    }
    if (probed.errorCode && !studioProbeError) {
      studioProbeError = probed.errorCode;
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
    ...(helperProbeError ? { helperProbeError } : {}),
    ...(studioProbeError ? { studioProbeError } : {}),
    ...(helperAccessError ? { helperAccessError } : {}),
    ...(helperChangedDuringProbe ? { helperChangedDuringProbe } : {}),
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
  if (probe.helperChangedDuringProbe) {
    const path = probe.helperPath ?? probe.overridePath ?? "(unknown helper path)";
    return [
      {
        code: "HELPER_CHANGED_DURING_PROBE",
        severity: "error",
        message: `Studio MCP helper at ${path} changed while it was being probed (file replaced during stat/access).`,
        hint: "The helper likely changed under us (e.g. a Studio update replacing it); refresh to re-probe the current file before spawning.",
        path,
      },
    ];
  }
  if (probe.helperProbeError) {
    const path = probe.helperPath ?? probe.overridePath ?? "(unknown helper path)";
    return [
      {
        code: "HELPER_INACCESSIBLE",
        severity: "error",
        message: `Studio MCP helper at ${path} exists but could not be accessed (${probe.helperProbeError}). This is a permissions/path problem, not a missing helper.`,
        hint: `Check read/execute permission on every directory leading to ${path} (and parent folders such as ~/Applications), replace a symlink loop at that path, and on macOS confirm the folder is not TCC-protected; then refresh. Errno: ${probe.helperProbeError}.`,
        path,
      },
    ];
  }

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
    const errnoNote = probe.helperAccessError ? ` (${probe.helperAccessError})` : "";
    const errnoHint = probe.helperAccessError ? ` The access errno ${probe.helperAccessError} distinguishes a permission problem from a missing file; restore execute permission (e.g. chmod +x) first.` : "";
    return [
      {
        code: "HELPER_NOT_EXECUTABLE",
        severity: "error",
        message: `Studio MCP helper exists but is not executable${errnoNote}: ${probe.helperPath}.`,
        hint: `Restore execute permission on the helper, or update/reinstall Roblox Studio (latest) so the helper is restored, then refresh.${errnoHint} Re-check the official path at https://create.roblox.com/docs/studio/mcp`,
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
  if (probe.studioProbeError) {
    const path = probe.studioAppPath ?? "(unknown Studio path)";
    return [
      {
        code: "STUDIO_INACCESSIBLE",
        severity: "error",
        message: `Roblox Studio at ${path} could not be accessed (${probe.studioProbeError}). This is a permissions/path problem, not a missing install.`,
        hint: `Check read/execute permission on every directory leading to ${path}, replace a symlink loop there, and on macOS confirm the folder is not TCC-protected; then refresh. Errno: ${probe.studioProbeError}.`,
        path,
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
