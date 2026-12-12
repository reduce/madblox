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
    const li = element("li", "tool", tool.name + (tool.toolClass ? " [" + tool.toolClass + "]" : ""));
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
  if (snapshot.approvalMode && typeof modeEl !== "undefined") modeEl.value = snapshot.approvalMode;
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

// --- Explorer tree + chat + approval prompt (issue #3) ---
// Same textContent-only rule as above: Studio/provider data is never
// inserted as markup.

const explorerTreeEl = document.getElementById("explorer-tree");
const explorerRefreshEl = document.getElementById("explorer-refresh");
const explorerStatusEl = document.getElementById("explorer-status");
const attachedEl = document.getElementById("attached-selection");
const promptEl = document.getElementById("chat-prompt");
const sendEl = document.getElementById("chat-send");
const chatStatusEl = document.getElementById("chat-status");
const chatLogEl = document.getElementById("chat-log");
const modeEl = document.getElementById("approval-mode");
const approvalPromptEl = document.getElementById("approval-prompt");
const approvalSummaryEl = document.getElementById("approval-summary");
const approvalApproveEl = document.getElementById("approval-approve");
const approvalDenyEl = document.getElementById("approval-deny");

const attachedSelection = new Map();
let pendingApprovalId = null;

function renderAttached() {
  const refs = Array.from(attachedSelection.keys());
  attachedEl.textContent = refs.length > 0
    ? "Attached to next prompt: " + refs.join(", ")
    : "No Explorer selection attached.";
}

function unwrapTree(result) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object") {
    if (Array.isArray(result.content)) {
      for (const part of result.content) {
        if (part && typeof part.text === "string") {
          try {
            return unwrapTree(JSON.parse(part.text));
          } catch {
            return null;
          }
        }
      }
    }
    if (result.structuredContent) return unwrapTree(result.structuredContent);
    if (Array.isArray(result.tree)) return result.tree;
    if (Array.isArray(result.children)) return [result];
  }
  return null;
}

function renderExplorerNodes(nodes, parentUl, parentPath) {
  for (const node of nodes) {
    const name = String(node.name || node.Name || node.path || "node");
    const className = String(node.className || node.ClassName || "");
    const ref = parentPath ? parentPath + "/" + name : name;
    const li = element("li", null);
    const label = element(
      "span",
      "explorer-node" + (attachedSelection.has(ref) ? " attached" : ""),
      name + (className ? " (" + className + ")" : ""),
    );
    label.addEventListener("click", () => {
      if (attachedSelection.has(ref)) {
        attachedSelection.delete(ref);
        label.classList.remove("attached");
      } else {
        attachedSelection.set(ref, className);
        label.classList.add("attached");
      }
      renderAttached();
    });
    li.appendChild(label);
    const children = Array.isArray(node.children) ? node.children : null;
    if (children && children.length > 0) {
      const ul = element("ul", null);
      renderExplorerNodes(children, ul, ref);
      li.appendChild(ul);
    }
    parentUl.appendChild(li);
  }
}

async function loadExplorer() {
  const api = window.madbloxBroker;
  if (!api || typeof api.explorerTree !== "function") {
    explorerStatusEl.textContent = "Explorer API unavailable in this build.";
    return;
  }
  explorerRefreshEl.disabled = true;
  try {
    const result = await api.explorerTree();
    const nodes = unwrapTree(result && result.tree);
    explorerTreeEl.replaceChildren();
    if (!nodes || nodes.length === 0) {
      explorerTreeEl.appendChild(
        element("li", null, "No Explorer tree reported (open a place in Studio, then load again)."),
      );
    } else {
      renderExplorerNodes(nodes, explorerTreeEl, "");
    }
    if (result && Array.isArray(result.diagnostics)) renderDiagnostics(result);
  } catch (error) {
    explorerStatusEl.textContent = "Explorer load failed: " + String(error);
  } finally {
    explorerRefreshEl.disabled = false;
  }
}

function appendChatStep(step) {
  const div = element("div", "chat-step");
  const headline = step.allowed
    ? step.toolName + " (" + step.toolClass + ") — applied"
    : step.toolName + " (" + step.toolClass + ") — DENIED";
  div.appendChild(element("strong", null, headline));
  if (step.summary) {
    const pre = element("pre", null, step.summary);
    div.appendChild(pre);
  }
  if (step.diagnostic) {
    div.appendChild(
      element("p", "diag diag-" + step.diagnostic.severity, step.diagnostic.code + ": " + step.diagnostic.message),
    );
  }
  chatLogEl.appendChild(div);
}

async function sendChat() {
  const api = window.madbloxBroker;
  if (!api || typeof api.chatSend !== "function") {
    chatStatusEl.textContent = "Chat API unavailable in this build.";
    return;
  }
  const prompt = promptEl.value.trim();
  if (!prompt) {
    chatStatusEl.textContent = "Write a prompt first.";
    return;
  }
  sendEl.disabled = true;
  chatStatusEl.textContent = "Sending…";
  try {
    const selection = Array.from(attachedSelection.entries()).map(function (entry) {
      return { ref: entry[0], className: entry[1] || undefined };
    });
    const result = await api.chatSend({ prompt: prompt, selection: selection });
    if (result && result.providerText) {
      chatLogEl.appendChild(element("p", null, result.providerText));
    }
    const steps = result && Array.isArray(result.steps) ? result.steps : [];
    for (const step of steps) appendChatStep(step);
    const diags = result && Array.isArray(result.diagnostics) ? result.diagnostics : [];
    for (const d of diags) {
      if (d && (d.code === "PROVIDER_NOT_CONFIGURED" || d.code === "PROVIDER_TURN_FAILED")) {
        chatStatusEl.textContent = d.code + ": " + d.message + " Hint: " + d.hint;
      }
    }
    chatStatusEl.textContent = steps.length > 0 ? "Turn complete." : "Turn complete (no tool calls proposed).";
  } catch (error) {
    chatStatusEl.textContent = "Chat failed: " + String(error);
  } finally {
    sendEl.disabled = false;
  }
}

function decideApproval(allowed) {
  const api = window.madbloxBroker;
  if (pendingApprovalId !== null && api && typeof api.approvalDecision === "function") {
    void api.approvalDecision(pendingApprovalId, allowed);
  }
  pendingApprovalId = null;
  approvalPromptEl.hidden = true;
}

explorerRefreshEl.addEventListener("click", () => { void loadExplorer(); });
sendEl.addEventListener("click", () => { void sendChat(); });
approvalApproveEl.addEventListener("click", () => decideApproval(true));
approvalDenyEl.addEventListener("click", () => decideApproval(false));
modeEl.addEventListener("change", async () => {
  const api = window.madbloxBroker;
  if (api && typeof api.setApprovalMode === "function") {
    const result = await api.setApprovalMode(modeEl.value);
    if (result && result.approvalMode) modeEl.value = result.approvalMode;
  }
});

if (window.madbloxBroker && typeof window.madbloxBroker.onApprovalRequest === "function") {
  window.madbloxBroker.onApprovalRequest(function (request) {
    if (!request) return;
    pendingApprovalId = request.id;
    approvalSummaryEl.textContent =
      request.toolName + " (" + request.toolClass + ")" +
      (request.summary ? "\n" + request.summary : "") +
      "\n(Approve within " + Math.round((request.timeoutMs || 30000) / 1000) + "s or it is denied.)";
    approvalPromptEl.hidden = false;
  });
}

renderAttached();
