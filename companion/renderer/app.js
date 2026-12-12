"use strict";

// Minimal renderer: session picker + diagnostics + tool list.
// All broker data arrives via the preload bridge (window.madbloxBroker);
// everything is rendered with textContent — never innerHTML — so Studio
// data cannot inject markup into this window.

const diagnosticsEl = document.getElementById("diagnostics");
const bridgeStatusEl = document.getElementById("bridge-status");
const pickerEl = document.getElementById("session-picker");
const refreshButtonEl = document.getElementById("refresh-button");
const selectionStatusEl = document.getElementById("selection-status");
const toolsEl = document.getElementById("tools");

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function renderDiagnostics(snapshot) {
  diagnosticsEl.replaceChildren();
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  if (diagnostics.length === 0) {
    diagnosticsEl.appendChild(
      element("li", "diag diag-ok", "No diagnostics reported."),
    );
    return;
  }
  for (const d of diagnostics) {
    const li = element("li", "diag diag-" + d.severity);
    li.appendChild(element("strong", null, d.code + " "));
    li.appendChild(document.createTextNode(d.message + " "));
    const hint = element("span", "hint", "Hint: " + d.hint);
    li.appendChild(hint);
    diagnosticsEl.appendChild(li);
  }
}

function renderSessions(snapshot) {
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const selectedId = snapshot.selectedStudioId || null;
  pickerEl.replaceChildren();

  if (sessions.length === 0) {
    const option = element("option", null, "No open Studio sessions reported");
    option.value = "";
    pickerEl.appendChild(option);
    pickerEl.disabled = true;
    selectionStatusEl.textContent =
      "Open a place in Studio and enable it as an MCP server, then Refresh.";
    return;
  }

  pickerEl.disabled = false;
  const placeholder = element(
    "option",
    null,
    selectedId ? "Session selected below" : "Pick a session…",
  );
  placeholder.value = "";
  pickerEl.appendChild(placeholder);

  for (const session of sessions) {
    const label =
      session.name && session.name !== session.studioId
        ? session.name + " (" + session.studioId + ")"
        : session.studioId;
    const option = element("option", null, label);
    option.value = session.studioId;
    if (session.studioId === selectedId) option.selected = true;
    pickerEl.appendChild(option);
  }

  selectionStatusEl.textContent = selectedId
    ? "Selected studio_id: " + selectedId
    : sessions.length > 1
      ? "Multiple sessions open — pick the intended place. Never guess a studio_id."
      : "One session open: " + sessions[0].studioId;
}

function renderTools(snapshot) {
  toolsEl.replaceChildren();
  const tools = Array.isArray(snapshot.tools) ? snapshot.tools : [];
  if (snapshot.toolsError) {
    toolsEl.appendChild(
      element("li", "tool-error", "Could not list tools: " + snapshot.toolsError),
    );
    return;
  }
  if (tools.length === 0) {
    toolsEl.appendChild(
      element("li", null, "No tools listed (broker not connected to Studio MCP yet)."),
    );
    return;
  }
  for (const tool of tools) {
    const li = element("li", "tool", tool.name);
    if (tool.description) {
      li.appendChild(element("span", "tool-desc", " — " + tool.description));
    }
    toolsEl.appendChild(li);
  }
}

function render(snapshot) {
  bridgeStatusEl.textContent =
    "Broker state: " +
    (snapshot.state || "unknown") +
    (snapshot.helperPath ? " · helper: " + snapshot.helperPath : "") +
    (snapshot.port ? " · loopback HTTP: 127.0.0.1:" + snapshot.port : "");
  renderDiagnostics(snapshot);
  renderSessions(snapshot);
  renderTools(snapshot);
}

async function load() {
  const api = window.madbloxBroker;
  if (!api) {
    bridgeStatusEl.textContent =
      "Preload bridge unavailable (window.madbloxBroker missing) — is the companion main process running?";
    return;
  }
  refreshButtonEl.disabled = true;
  try {
    const snapshot = await api.refresh();
    render(snapshot);
  } catch (error) {
    bridgeStatusEl.textContent = "Refresh failed: " + String(error);
  } finally {
    refreshButtonEl.disabled = false;
  }
}

pickerEl.addEventListener("change", async () => {
  const api = window.madbloxBroker;
  const studioId = pickerEl.value;
  if (!api || !studioId) return;
  const result = await api.select(studioId);
  if (result && Array.isArray(result.diagnostics)) {
    renderDiagnostics(result);
  }
  selectionStatusEl.textContent = result && result.ok
    ? "Selected studio_id: " + result.selectedStudioId
    : "Selection rejected — refresh sessions and pick a listed studio_id.";
});

refreshButtonEl.addEventListener("click", () => {
  void load();
});

void load();
