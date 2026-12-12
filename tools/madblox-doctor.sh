#!/usr/bin/env bash
# madblox-doctor.sh -- host readiness check for the madblox loops.
#
# Prints one line per check:  PASS|WARN|FAIL  <check>  <detail>
# then a SUMMARY line with counts. Exits 1 iff at least one check FAILs.
#
# Required for the Studio loop (missing = FAIL): Roblox Studio app,
# the StudioMCP helper inside it, at least one agent CLI (claude or codex,
# reported in aggregate as `agent-cli`), and git.
# Everything else missing is WARN: the Rojo toolchain (rokit/rojo/stylua/
# luau-lsp/wally) is normally pinned per-project and installed by
# `rokit install` (see loops/ci-gate-loop.yaml), and blender/gh are optional.
# WARNs therefore never fail the doctor; they surface in the evidence log
# and the loop gates that actually need a tool still block on it.
#
# No dependencies beyond bash and macOS/Linux core utilities
# (command, test, printf, head). No arguments; safe to run from any cwd.

set -u

pass_count=0
warn_count=0
fail_count=0

emit() {
    # emit <PASS|WARN|FAIL> <check> <detail>
    printf '%s  %s  %s\n' "$1" "$2" "$3"
    case "$1" in
        PASS) pass_count=$((pass_count + 1)) ;;
        WARN) warn_count=$((warn_count + 1)) ;;
        FAIL) fail_count=$((fail_count + 1)) ;;
    esac
}

HOME_DIR="${HOME:-}"

# resolve_tool <name>: print the executable path for <name> if found on
# PATH, else in ~/.rokit/bin (where rokit installs pinned tools), else
# print nothing.
resolve_tool() {
    _name="$1"
    _path="$(command -v "$_name" 2>/dev/null || true)"
    if [ -n "$_path" ] && [ -x "$_path" ]; then
        printf '%s\n' "$_path"
        return 0
    fi
    if [ -n "$HOME_DIR" ] && [ -x "$HOME_DIR/.rokit/bin/$_name" ]; then
        printf '%s\n' "$HOME_DIR/.rokit/bin/$_name"
        return 0
    fi
    return 0
}

# first_version_line <path>: first line of `<path> --version`, or empty.
# stdin is /dev/null so a tool that ignores --version and reads stdin
# (e.g. an LSP server) sees EOF and exits instead of hanging the doctor.
first_version_line() {
    "$1" --version </dev/null 2>/dev/null | head -n 1 || true
}

# check_tool <check> <severity-if-missing> <bin-name> <missing-hint>
check_tool() {
    _check="$1"
    _severity="$2"
    _bin="$3"
    _hint="$4"
    _resolved="$(resolve_tool "$_bin")"
    if [ -n "$_resolved" ]; then
        _version="$(first_version_line "$_resolved")"
        if [ -n "$_version" ]; then
            emit PASS "$_check" "$_resolved ($_version)"
        else
            emit PASS "$_check" "$_resolved"
        fi
    else
        emit "$_severity" "$_check" "not found on PATH or in ~/.rokit/bin -- $_hint"
    fi
}

# --- Roblox Studio app -------------------------------------------------------
studio_app=""
for _cand in "/Applications/RobloxStudio.app" "$HOME_DIR/Applications/RobloxStudio.app"; do
    if [ -n "$_cand" ] && [ -d "$_cand" ]; then
        studio_app="$_cand"
        break
    fi
done
if [ -z "$studio_app" ]; then
    _studio_bin="$(command -v RobloxStudio 2>/dev/null || true)"
    if [ -n "$_studio_bin" ]; then
        studio_app="$_studio_bin"
    fi
fi
if [ -n "$studio_app" ]; then
    emit PASS studio-app "$studio_app"
else
    emit FAIL studio-app "not found in /Applications, ~/Applications, or on PATH (RobloxStudio) -- install Roblox Studio"
fi

# --- StudioMCP helper (official Studio MCP server binary) --------------------
# On macOS the official docs give this path inside the app bundle:
# /Applications/RobloxStudio.app/Contents/MacOS/StudioMCP
# Never executed here: it is a stdio MCP server and would block on stdin.
studio_mcp=""
for _cand in \
    "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP" \
    "$HOME_DIR/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP"; do
    if [ -n "$_cand" ] && [ -x "$_cand" ]; then
        studio_mcp="$_cand"
        break
    fi
done
if [ -z "$studio_mcp" ] && [ -n "$studio_app" ]; then
    case "$studio_app" in
        *.app)
            _cand="$studio_app/Contents/MacOS/StudioMCP"
            if [ -x "$_cand" ]; then
                studio_mcp="$_cand"
            fi
            ;;
    esac
fi
if [ -z "$studio_mcp" ]; then
    _mcp_bin="$(command -v StudioMCP 2>/dev/null || true)"
    if [ -n "$_mcp_bin" ] && [ -x "$_mcp_bin" ]; then
        studio_mcp="$_mcp_bin"
    fi
fi
if [ -n "$studio_mcp" ]; then
    emit PASS studio-mcp "$studio_mcp"
else
    emit FAIL studio-mcp "StudioMCP helper not found (expected at RobloxStudio.app/Contents/MacOS/StudioMCP on macOS) -- install/update Studio, then enable Studio as MCP server"
fi

# --- Agent CLI (at least one of claude / codex is required) -------------------
claude_path="$(resolve_tool claude)"
codex_path="$(resolve_tool codex)"

if [ -n "$claude_path" ]; then
    _version="$(first_version_line "$claude_path")"
    if [ -n "$_version" ]; then
        emit PASS claude "$claude_path ($_version)"
    else
        emit PASS claude "$claude_path"
    fi
else
    emit WARN claude "not found on PATH or in ~/.rokit/bin -- install Claude Code, or use codex"
fi

if [ -n "$codex_path" ]; then
    _version="$(first_version_line "$codex_path")"
    if [ -n "$_version" ]; then
        emit PASS codex "$codex_path ($_version)"
    else
        emit PASS codex "$codex_path"
    fi
else
    emit WARN codex "not found on PATH or in ~/.rokit/bin -- install Codex CLI, or use claude"
fi

if [ -n "$claude_path" ] && [ -n "$codex_path" ]; then
    emit PASS agent-cli "claude and codex present"
elif [ -n "$claude_path" ]; then
    emit PASS agent-cli "claude present (codex missing, not required)"
elif [ -n "$codex_path" ]; then
    emit PASS agent-cli "codex present (claude missing, not required)"
else
    emit FAIL agent-cli "neither claude nor codex found on PATH -- install at least one agent CLI"
fi

# --- Rojo toolchain (project-pinned via rokit; WARN at doctor stage) ----------
check_tool rokit WARN rokit "install rokit, then run rokit install in the project"
check_tool rojo WARN rojo "install via rokit install in the project (rokit.toml)"
check_tool stylua WARN stylua "install via rokit install in the project (rokit.toml)"
check_tool luau-lsp WARN luau-lsp "install via rokit install in the project (rokit.toml)"
check_tool wally WARN wally "optional unless the project has wally.toml; install via rokit install"

# --- Blender (optional sidecar) ----------------------------------------------
blender_path="$(command -v blender 2>/dev/null || true)"
if [ -n "$blender_path" ] && [ -x "$blender_path" ]; then
    _version="$(first_version_line "$blender_path")"
    if [ -n "$_version" ]; then
        emit PASS blender "$blender_path ($_version)"
    else
        emit PASS blender "$blender_path"
    fi
else
    _blender_app=""
    for _cand in "/Applications/Blender.app" "$HOME_DIR/Applications/Blender.app"; do
        if [ -n "$_cand" ] && [ -d "$_cand" ]; then
            _blender_app="$_cand"
            break
        fi
    done
    if [ -n "$_blender_app" ]; then
        emit PASS blender "$_blender_app"
    else
        emit WARN blender "not found on PATH or in /Applications -- optional, needed only for Blender asset steps"
    fi
fi

# --- git / gh ------------------------------------------------------------------
check_tool git FAIL git "install git -- required, Rojo projects are git working trees"
check_tool gh WARN gh "optional -- install GitHub CLI for PR workflow"

# --- Summary -------------------------------------------------------------------
printf 'SUMMARY  pass=%d warn=%d fail=%d\n' "$pass_count" "$warn_count" "$fail_count"

if [ "$fail_count" -gt 0 ]; then
    exit 1
fi
exit 0
