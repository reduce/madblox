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

function safeText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return "";
}
let pickerRejectionText = null;

function renderDiagnostics(snapshot) {
  diagnosticsEl.replaceChildren();
  const diagnostics = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  if (diagnostics.length === 0) {
    diagnosticsEl.appendChild(
      element("li", "diag diag-ok", "No diagnostics reported."),
    );
    return;
  }
  let skipped = 0;
  for (const d of diagnostics) {
    if (!d || typeof d !== "object") {
      skipped += 1;
      continue;
    }
    const severity = d.severity === "ok" || d.severity === "warn" || d.severity === "error" ? d.severity : "info";
    const li = element("li", "diag diag-" + severity);
    li.appendChild(element("strong", null, (typeof d.code === "string" && d.code ? d.code : "DIAGNOSTIC") + " "));
    li.appendChild(document.createTextNode(safeText(d.message) + " "));
    if (typeof d.hint === "string" && d.hint) {
      li.appendChild(element("span", "hint", "Hint: " + d.hint));
    }
    diagnosticsEl.appendChild(li);
  }
  if (skipped > 0) {
    diagnosticsEl.appendChild(
      element("li", "diag diag-warn", "Skipped " + skipped + " malformed diagnostic entries."),
    );
  }
}

function renderSessions(snapshot) {
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const selectedId = snapshot.selectedStudioId || null;
  pickerEl.replaceChildren();
  const valid = [];
  let skipped = 0;
  const seenStudioIds = new Set();
  for (const session of sessions) {
    if (!session || typeof session !== "object") {
      skipped += 1;
      continue;
    }
    const rawId = session.studioId;
    const studioId =
      typeof rawId === "string" ? rawId.trim() : typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : "";
    if (!studioId) {
      skipped += 1;
      continue;
    }
    if (seenStudioIds.has(studioId)) {
      skipped += 1;
      continue;
    }
    seenStudioIds.add(studioId);
    const name = typeof session.name === "string" && session.name ? session.name : studioId;
    valid.push({ studioId, name });
  }

  if (valid.length === 0) {
    const option = element("option", null, "No open Studio sessions reported");
    option.value = "";
    pickerEl.appendChild(option);
    pickerEl.disabled = true;
    selectionStatusEl.textContent =
      pickerRejectionText ||
      (skipped > 0
        ? "No valid sessions reported. Skipped " + skipped + " malformed session entries."
        : "Open a place in Studio and enable it as an MCP server, then Refresh.");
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

  for (const entry of valid) {
    const label = entry.name !== entry.studioId ? entry.name + " (" + entry.studioId + ")" : entry.studioId;
    const option = element("option", null, label);
    option.value = entry.studioId;
    if (entry.studioId === selectedId) option.selected = true;
    pickerEl.appendChild(option);
  }

  const baseStatus = selectedId
    ? "Selected studio_id: " + selectedId
    : valid.length > 1
      ? "Multiple sessions open — pick the intended place. Never guess a studio_id."
      : "One session open: " + valid[0].studioId;
  selectionStatusEl.textContent =
    pickerRejectionText || (skipped > 0 ? baseStatus + " Skipped " + skipped + " malformed session entries." : baseStatus);
}

function renderTools(snapshot) {
  toolsEl.replaceChildren();
  const tools = Array.isArray(snapshot.tools) ? snapshot.tools : [];
  if (snapshot.toolsError) {
    toolsEl.appendChild(
      element("li", "tool-error", "Could not list tools: " + (safeText(snapshot.toolsError) || "unknown error")),
    );
    return;
  }
  const seenNames = new Set();
  const wellFormed = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string") {
      continue;
    }
    const name = tool.name.trim();
    if (!name || seenNames.has(name)) {
      continue;
    }
    seenNames.add(name);
    wellFormed.push({ tool, name });
  }
  if (wellFormed.length === 0) {
    toolsEl.appendChild(
      element("li", null, "No tools listed (broker not connected to Studio MCP yet)."),
    );
    return;
  }
  for (const { tool, name } of wellFormed) {
    const toolClassText = safeText(tool.toolClass);
    const li = element("li", "tool", name + (toolClassText ? " [" + toolClassText + "]" : ""));
    const descriptionText = safeText(tool.description);
    if (descriptionText) {
      li.appendChild(element("span", "tool-desc", " \u2014 " + descriptionText));
    }
    toolsEl.appendChild(li);
  }
}

let lastSnapshot = null;
let lastApprovalMode = null;

function render(snapshot) {
  lastSnapshot = snapshot;
  if (snapshot.approvalMode) lastApprovalMode = snapshot.approvalMode;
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
  try {
    const result = await api.select(studioId);
    if (result && Array.isArray(result.diagnostics)) {
      renderDiagnostics(result);
    }
    if (result && result.ok) {
      pickerRejectionText = null;
      selectionStatusEl.textContent = "Selected studio_id: " + result.selectedStudioId;
    } else {
      pickerRejectionText = "Selection rejected — refresh sessions and pick a listed studio_id.";
      if (lastSnapshot) {
        renderSessions(lastSnapshot);
        pickerEl.value = lastSnapshot.selectedStudioId || "";
      }
      selectionStatusEl.textContent = pickerRejectionText;
    }
  } catch (error) {
    pickerRejectionText =
      "Selection failed: " + String(error) + " — reverted to the last known selection. Refresh to resync.";
    if (lastSnapshot) {
      renderSessions(lastSnapshot);
      pickerEl.value = lastSnapshot.selectedStudioId || "";
    } else {
      pickerEl.value = "";
    }
    selectionStatusEl.textContent = pickerRejectionText;
  }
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
const approvalQueue = [];
let currentApprovalRequest = null;

function renderAttached() {
  const refs = Array.from(attachedSelection.keys());
  attachedEl.textContent = refs.length > 0
    ? "Attached to next prompt: " + refs.join(", ")
    : "No Explorer selection attached.";
}

function unwrapTree(result, parseErrors) {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object") {
    if (Array.isArray(result.content)) {
      for (const part of result.content) {
        if (part && typeof part.text === "string") {
          let parsed;
          try {
            parsed = JSON.parse(part.text);
          } catch (error) {
            if (Array.isArray(parseErrors)) parseErrors.push(String(error));
          }
          const unwrapped = unwrapTree(parsed, parseErrors);
          if (unwrapped) return unwrapped;
        }
        if (part && typeof part === "object" && part.structuredContent) {
          const unwrappedStructured = unwrapTree(part.structuredContent, parseErrors);
          if (unwrappedStructured) return unwrappedStructured;
        }
      }
    }
    if (result.structuredContent) {
      const unwrapped = unwrapTree(result.structuredContent, parseErrors);
      if (unwrapped) return unwrapped;
    }
    if (Array.isArray(result.tree)) return result.tree;
    if (Array.isArray(result.children)) return [result];
  }
  return null;
}

function renderExplorerNodes(nodes, parentUl, parentPath) {
  let skipped = 0;
  if (!Array.isArray(nodes)) return 1;
  for (const node of nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      skipped += 1;
      continue;
    }
    try {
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
        skipped += renderExplorerNodes(children, ul, ref);
        li.appendChild(ul);
      }
      parentUl.appendChild(li);
    } catch {
      skipped += 1;
    }
  }
  return skipped;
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
    const parseErrors = [];
    const nodes = unwrapTree(result && result.tree, parseErrors);
    explorerTreeEl.replaceChildren();
    const statusParts = [];
    if (!nodes || nodes.length === 0) {
      explorerTreeEl.appendChild(
        element("li", null, "No Explorer tree reported (open a place in Studio, then load again)."),
      );
      if (parseErrors.length > 0) {
        statusParts.push(
          "Explorer tree parse failed: " + parseErrors[0] + " (a text part was not valid JSON; other payload parts were still tried).",
        );
      } else {
        statusParts.push("No Explorer tree reported (open a place in Studio, then load again).");
      }
    } else {
      const skipped = renderExplorerNodes(nodes, explorerTreeEl, "");
      if (parseErrors.length > 0) {
        statusParts.push(
          "Explorer tree loaded from a later payload part; an earlier text part failed to parse: " + parseErrors[0],
        );
      } else {
        statusParts.push("Explorer tree loaded.");
      }
      if (skipped > 0) {
        statusParts.push("Skipped " + skipped + " malformed Explorer entries.");
      }
    }
    explorerStatusEl.textContent = statusParts.join(" ");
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
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      chatStatusEl.textContent =
        "Chat failed: no result returned (status unknown — the turn may not have run).";
      return;
    }
    if (result && result.providerText) {
      chatLogEl.appendChild(element("p", null, result.providerText));
    }
    const steps = result && Array.isArray(result.steps) ? result.steps : [];
    for (const step of steps) {
      if (step && typeof step === "object") appendChatStep(step);
    }
    const diags = result && Array.isArray(result.diagnostics) ? result.diagnostics : [];
    let errorDiagText = null;
    for (const d of diags) {
      if (d && d.severity === "error") {
        errorDiagText = d.code + ": " + d.message + " Hint: " + d.hint;
      } else if (d && (d.code === "PROVIDER_NOT_CONFIGURED" || d.code === "PROVIDER_TURN_FAILED")) {
        errorDiagText = d.code + ": " + d.message + " Hint: " + d.hint;
      }
    }
    if (errorDiagText) {
      chatStatusEl.textContent = errorDiagText;
      return;
    }
    chatStatusEl.textContent = steps.length > 0 ? "Turn complete." : "Turn complete (no tool calls proposed).";
  } catch (error) {
    chatStatusEl.textContent = "Chat failed: " + String(error);
  } finally {
    sendEl.disabled = false;
  }
}

function showApprovalRequest(request) {
  currentApprovalRequest = request;
  pendingApprovalId = request.id;
  approvalSummaryEl.textContent =
    request.toolName + " (" + request.toolClass + ")" +
    (request.summary ? "\n" + request.summary : "") +
    "\n(Approve within " + Math.round((request.timeoutMs || 30000) / 1000) + "s or it is denied.)" +
    (approvalQueue.length > 0 ? "\n(" + approvalQueue.length + " more approval(s) queued)" : "");
  approvalPromptEl.hidden = false;
}

function showNextApproval() {
  const next = approvalQueue.length > 0 ? approvalQueue.shift() : null;
  if (!next) {
    currentApprovalRequest = null;
    pendingApprovalId = null;
    approvalPromptEl.hidden = true;
    return;
  }
  showApprovalRequest(next);
}

let approvalDecisionInFlight = false;

function decideApproval(allowed) {
  const api = window.madbloxBroker;
  const id = pendingApprovalId;
  if (id !== null && api && typeof api.approvalDecision === "function") {
    if (approvalDecisionInFlight) return Promise.resolve();
    approvalDecisionInFlight = true;
    return Promise.resolve()
      .then(() => api.approvalDecision(id, allowed))
      .then((result) => {
        approvalDecisionInFlight = false;
        if (result && result.ok === false) {
          const code =
            result.code ||
            (result.diagnostic && result.diagnostic.code) ||
            "APPROVAL_STALE_OR_UNKNOWN";
          if (approvalQueue.length > 0) {
            // The decided prompt is dead and a live prompt is queued:
            // advance instead of stranding the user on the dead prompt.
            currentApprovalRequest = null;
            pendingApprovalId = null;
            showNextApproval();
            chatStatusEl.textContent =
              "Approval decision refused (" + code + "): that prompt was stale or unknown and is closed; the next queued prompt is now shown.";
          } else {
            approvalPromptEl.hidden = false;
            chatStatusEl.textContent =
              "Approval decision refused (" + code + "): the prompt is still open \u2014 decide the prompt currently shown, or re-propose the call if it timed out.";
          }
          return;
        }
        currentApprovalRequest = null;
        pendingApprovalId = null;
        showNextApproval();
      })
      .catch((error) => {
        approvalDecisionInFlight = false;
        approvalPromptEl.hidden = false;
        chatStatusEl.textContent =
          "Approval decision failed: " + String(error) + " \u2014 the prompt is still open; try again or it will time out denied.";
      });
  }
  currentApprovalRequest = null;
  pendingApprovalId = null;
  showNextApproval();
  return Promise.resolve();
}

explorerRefreshEl.addEventListener("click", () => { void loadExplorer(); });
sendEl.addEventListener("click", () => { void sendChat(); });
approvalApproveEl.addEventListener("click", () => decideApproval(true));
approvalDenyEl.addEventListener("click", () => decideApproval(false));
modeEl.addEventListener("change", async () => {
  const api = window.madbloxBroker;
  if (!api || typeof api.setApprovalMode !== "function") return;
  try {
    const result = await api.setApprovalMode(modeEl.value);
    if (result && result.approvalMode) {
      modeEl.value = result.approvalMode;
      lastApprovalMode = result.approvalMode;
    }
  } catch (error) {
    modeEl.value = lastApprovalMode || lastSnapshot?.approvalMode || "read_only";
    chatStatusEl.textContent =
      "Approval mode change failed: " + String(error) + " — reverted to " + modeEl.value + " (the gate mode is unchanged). Refresh to resync.";
  }
});

if (window.madbloxBroker && typeof window.madbloxBroker.onApprovalRequest === "function") {
  window.madbloxBroker.onApprovalRequest(function (request) {
    if (!request || typeof request !== "object") return;
    approvalQueue.push(request);
    if (currentApprovalRequest === null) {
      showNextApproval();
    } else {
      showApprovalRequest(currentApprovalRequest);
    }
  });
}

renderAttached();
