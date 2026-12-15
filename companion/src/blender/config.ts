import type { Diagnostic } from "../diagnostics";

/**
 * Blender sidecar configuration (issue #7, research §4.2/§5/§6 Phase 3).
 *
 * Licence posture (docs/decisions/004 §2, `ahujasid/mcp-for-blender` row):
 * GPL-3.0 — **external-process only**. madblox launches/configures the
 * unmodified upstream server as a separate process and ships no copy of
 * its code or text. The "pinned installer" is therefore *configuration,
 * not vendoring*: the user (or a future installer step outside this repo)
 * downloads the upstream release artifact named by
 * `MADBLOX_BLENDER_MCP_RELEASE_URL` at exactly
 * `MADBLOX_BLENDER_MCP_VERSION`, verifies any upstream-published hash,
 * and points `MADBLOX_BLENDER_MCP_CMD` at the installed server. Nothing
 * GPL-licensed is downloaded, patched, or redistributed by madblox.
 */

export const BLENDER_MCP_CMD_ENV = "MADBLOX_BLENDER_MCP_CMD";
export const BLENDER_MCP_VERSION_ENV = "MADBLOX_BLENDER_MCP_VERSION";
export const BLENDER_MCP_RELEASE_URL_ENV = "MADBLOX_BLENDER_MCP_RELEASE_URL";
export const BLENDER_TIMEOUT_MS_ENV = "MADBLOX_BLENDER_TIMEOUT_MS";
export const BLENDER_GENERATE_TOOL_ENV = "MADBLOX_BLENDER_GENERATE_TOOL";
export const BLENDER_EXPORT_TOOL_ENV = "MADBLOX_BLENDER_EXPORT_TOOL";

/** Default upstream tool names, overridable per env (servers differ). */
export const DEFAULT_BLENDER_GENERATE_TOOL = "generate_model";
export const DEFAULT_BLENDER_EXPORT_TOOL = "export_model";

export interface BlenderSidecarConfig {
  /** Server command line (whitespace-split path + args), if configured. */
  command: string | null;
  args: string[];
  /** Pinned upstream version the command is expected to match, if recorded. */
  version: string | null;
  /** Pinned upstream release URL the binary was downloaded from, if recorded. */
  releaseUrl: string | null;
  timeoutMs: number;
  generateTool: string;
  exportTool: string;
  diagnostics: Diagnostic[];
}

export const DEFAULT_BLENDER_TIMEOUT_MS = 5000;
export const MAX_BLENDER_TIMEOUT_MS = 2147483647;

function parseTimeout(raw: string | undefined): {
  timeoutMs: number;
  diagnostic: Diagnostic | null;
} {
  if (raw === undefined || raw.trim().length === 0) {
    return { timeoutMs: DEFAULT_BLENDER_TIMEOUT_MS, diagnostic: null };
  }
  const n = Number(raw.trim());
  if (Number.isInteger(n) && Number.isFinite(n) && n > 0 && !(n > MAX_BLENDER_TIMEOUT_MS)) {
    return { timeoutMs: n, diagnostic: null };
  }
  return {
    timeoutMs: DEFAULT_BLENDER_TIMEOUT_MS,
    diagnostic: {
      code: "BLENDER_TIMEOUT_INVALID",
      severity: "warn",
      message: `${BLENDER_TIMEOUT_MS_ENV} "${raw}" is not a valid timeout (expected a positive finite number of milliseconds up to ${MAX_BLENDER_TIMEOUT_MS}); falling back to ${DEFAULT_BLENDER_TIMEOUT_MS}ms.`,
      hint: `Unset ${BLENDER_TIMEOUT_MS_ENV} for the default ${DEFAULT_BLENDER_TIMEOUT_MS}ms, or set it to a positive number of milliseconds at most ${MAX_BLENDER_TIMEOUT_MS}, then restart/refresh.`,
    },
  };
}

/** Whitespace-split like `MADBLOX_STUDIO_MCP_CMD`; quoted paths unsupported. */
export function splitCommandLine(cmd: string): { command: string; args: string[] } {
  const parts = cmd.trim().split(/\s+/).filter(Boolean);
  return { command: parts[0] ?? "", args: parts.slice(1) };
}

export function resolveBlenderConfig(
  env: NodeJS.ProcessEnv = process.env,
): BlenderSidecarConfig {
  const rawCmd = env[BLENDER_MCP_CMD_ENV]?.trim() ?? "";
  const { command, args } = rawCmd ? splitCommandLine(rawCmd) : { command: "", args: [] };
  const version = env[BLENDER_MCP_VERSION_ENV]?.trim() || null;
  const releaseUrl = env[BLENDER_MCP_RELEASE_URL_ENV]?.trim() || null;
  const diagnostics: Diagnostic[] = [];
  const parsedTimeout = parseTimeout(env[BLENDER_TIMEOUT_MS_ENV]);
  if (parsedTimeout.diagnostic) diagnostics.push(parsedTimeout.diagnostic);

  if (!command) {
    diagnostics.push({
      code: "BLENDER_SIDECAR_NOT_CONFIGURED",
      severity: "warn",
      message: `No external Blender MCP server configured (${BLENDER_MCP_CMD_ENV} unset).`,
      hint: `Install a Blender MCP server yourself (e.g. the pinned upstream release at ${releaseUrl ?? "its public release page"}${version ? `, version ${version}` : ""}), then set ${BLENDER_MCP_CMD_ENV} to its command line. madblox never bundles GPL-licensed server code (decision 004).`,
    });
  } else if (!version) {
    diagnostics.push({
      code: "BLENDER_SIDECAR_VERSION_UNPINNED",
      severity: "warn",
      message: `Blender sidecar command is set but no pinned version is recorded (${BLENDER_MCP_VERSION_ENV} unset).`,
      hint: `Record the upstream version you installed in ${BLENDER_MCP_VERSION_ENV} (and its release URL in ${BLENDER_MCP_RELEASE_URL_ENV}) so the external process is reproducible. No code is vendored either way.`,
    });
  }

  return {
    command: command || null,
    args,
    version,
    releaseUrl,
    timeoutMs: parsedTimeout.timeoutMs,
    generateTool: env[BLENDER_GENERATE_TOOL_ENV]?.trim() || DEFAULT_BLENDER_GENERATE_TOOL,
    exportTool: env[BLENDER_EXPORT_TOOL_ENV]?.trim() || DEFAULT_BLENDER_EXPORT_TOOL,
    diagnostics,
  };
}

/**
 * Human-readable pinned-installer descriptor. This is documentation data
 * only: it names the upstream artifact to download; madblox performs no
 * download and contains no upstream code.
 */
export function describePinnedInstaller(config: BlenderSidecarConfig): {
  externalProcessOnly: true;
  licenceNote: string;
  version: string | null;
  releaseUrl: string | null;
  steps: string[];
} {
  return {
    externalProcessOnly: true,
    licenceNote:
      "ahujasid/mcp-for-blender is GPL-3.0 (decision 004 §2): launched as an unmodified external process only; no GPL code/text is copied into madblox.",
    version: config.version,
    releaseUrl: config.releaseUrl,
    steps: [
      "Download the upstream release artifact at the pinned URL/version (outside madblox).",
      "Verify any hash/checksum upstream publishes for that artifact.",
      "Install it yourself and set MADBLOX_BLENDER_MCP_CMD to the installed server command line.",
      `Record the pin: ${BLENDER_MCP_VERSION_ENV}=<version> ${BLENDER_MCP_RELEASE_URL_ENV}=<release url>.`,
    ],
  };
}
