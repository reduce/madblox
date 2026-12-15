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

const BIDI_CONTROL_RANGES = [[0x061c, 0x061c], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
const BIDI_CONTROL_RE = new RegExp("[" + BIDI_CONTROL_RANGES.map((range) => (range[0] === range[1] ? String.fromCharCode(range[0]) : String.fromCharCode(range[0]) + "-" + String.fromCharCode(range[1]))).join("") + "]", "g");
function sanitizeDisplayText(value) {
  return String(value)
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(BIDI_CONTROL_RE, "");
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = sanitizeDisplayText(text);
  return el;
}

function safeText(value) {
  if (typeof value === "string") return sanitizeDisplayText(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return "";
}
let pickerRejectionText = null;
function childCount(el) { return el ? ((el.children && el.children.length) || (el.childNodes && el.childNodes.length) || 0) : 0; }
function markRefreshFailure(causeText, bridgeText) {
  const cause = sanitizeDisplayText(String(causeText));
  bridgeStatusEl.textContent = bridgeText || ("Refresh failed: " + cause + " \u2014 diagnostics/tools below are unknown or stale (not current); refresh again to resync.");
  diagnosticsEl.replaceChildren(element("li", "diag diag-error", "Refresh failed: " + cause + " \u2014 diagnostics unknown (stale; refresh again)."));
  toolsEl.replaceChildren(element("li", "tool-error", "Refresh failed: " + cause + " \u2014 tools unknown/stale (refresh again)."));
  const providerLabelEl = document.getElementById("provider-label");
  if (providerLabelEl) {
    const current = typeof providerLabelEl.textContent === "string" ? providerLabelEl.textContent : "";
    if (lastSnapshot && current && current.indexOf("unknown") === -1 && current.indexOf("stale") === -1 && current.indexOf("refresh failed") === -1 && current.indexOf("refreshing") === -1) {
      providerLabelEl.textContent = current + " (stale \u2014 refresh failed)";
    } else {
      providerLabelEl.textContent = "Current agent: unknown (refresh failed)";
    }
  }
  const modeSelectEl = document.getElementById("approval-mode");
  if (modeSelectEl) modeSelectEl.disabled = true;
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
  if (snapshot.approvalMode) { const ms = document.getElementById("approval-mode"); if (ms) { ms.value = snapshot.approvalMode; ms.disabled = false; } }
  const providerLabelEl = document.getElementById("provider-label");
  if (providerLabelEl) {
    const labelText = typeof snapshot.providerLabel === "string" ? (snapshot.providerLabel ? snapshot.providerLabel : "") : (typeof snapshot.providerId === "string" ? snapshot.providerId : "");
    if (!labelText) {
      providerLabelEl.textContent = "Current agent: none configured (No chat provider configured)";
    } else {
      let probeOk = snapshot.providerProbeOk;
      if (probeOk === undefined) {
        if (snapshot.providerProbe) {
          if (typeof snapshot.providerProbe === "object") probeOk = snapshot.providerProbe.ok;
        }
      }
      if (probeOk === true) {
        providerLabelEl.textContent = "Current agent: " + sanitizeDisplayText(labelText);
      } else if (probeOk === false) {
        providerLabelEl.textContent = "Configured agent (unverified): " + sanitizeDisplayText(labelText) + " \u2014 probe failed (see diagnostics)";
      } else if (probeOk === null) {
        providerLabelEl.textContent = "Configured agent (unverified): " + sanitizeDisplayText(labelText) + " \u2014 no successful probe";
      } else {
        providerLabelEl.textContent = "Current agent: " + sanitizeDisplayText(labelText);
      }
    }
  }
  renderDiagnostics(snapshot);
  renderSessions(snapshot);
  renderTools(snapshot);
}

let refreshSeq = 0;
let refreshFlight = null;
async function load() {
  const api = window.madbloxBroker;
  if (!api) { markRefreshFailure("Preload bridge unavailable (window.madbloxBroker missing)", "Preload bridge unavailable (window.madbloxBroker missing) \u2014 is the companion main process running?"); return; }
  const now = Date.now();
  if (refreshFlight && 50 > now - refreshFlight.startedAt) { refreshFlight.queued = true; return refreshFlight.promise; }
  const flight = { seq: ++refreshSeq, startedAt: now, queued: false, promise: null };
  flight.promise = (async () => {
    let currentSeq = flight.seq;
    for (;;) {
      refreshButtonEl.disabled = true;
      try {
        const snapshot = await api.refresh();
        if (currentSeq === refreshSeq) render(snapshot);
      } catch (error) {
        if (currentSeq === refreshSeq) markRefreshFailure(String(error));
      } finally {
        if (currentSeq === refreshSeq) refreshButtonEl.disabled = false;
      }
      if (!flight.queued || currentSeq !== refreshSeq) break;
      flight.queued = false;
      currentSeq = ++refreshSeq;
    }
  })();
  refreshFlight = flight;
  const clearFlight = () => { if (refreshFlight === flight) refreshFlight = null; };
  flight.promise.then(clearFlight, clearFlight);
  return flight.promise;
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
let currentExplorerKeys = new Set();
let pendingApprovalId = null;
const approvalQueue = [];
let currentApprovalRequest = null;
let currentApprovalExpired = false;

function renderAttached() {
  const live = [];
  const stale = [];
  for (const entry of attachedSelection.entries()) {
    const label = entry[0].indexOf("id:") === 0 ? entry[1].ref + " (" + entry[0] + ")" : entry[1].ref;
    const isStale = entry[1] && typeof entry[1] === "object" && entry[1].stale === true;
    (isStale ? stale : live).push(label);
  }
  const parts = [];
  if (stale.length > 0) parts.push("Stale — not sent (removed from next prompt): " + stale.join(", "));
  if (live.length > 0) parts.push("Attached to next prompt: " + live.join(", "));
  else if (stale.length === 0) parts.push("No Explorer selection attached.");
  attachedEl.textContent = parts.join(" ");
  if (attachedEl.classList && typeof attachedEl.classList.add === "function") {
    if (stale.length > 0) attachedEl.classList.add("attached-stale"); else attachedEl.classList.remove("attached-stale");
  }
}

function unwrapTree(result, parseErrors, seen) {
  const visited = seen || new Set();
  if (result && typeof result === "object") {
    if (visited.has(result)) return null;
    visited.add(result);
  }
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
          const unwrapped = unwrapTree(parsed, parseErrors, visited);
          if (unwrapped) return unwrapped;
        }
        if (part && typeof part === "object" && part.structuredContent) {
          const unwrappedStructured = unwrapTree(part.structuredContent, parseErrors, visited);
          if (unwrappedStructured) return unwrappedStructured;
        }
      }
    }
    if (result.structuredContent) {
      const unwrapped = unwrapTree(result.structuredContent, parseErrors, visited);
      if (unwrapped) return unwrapped;
    }
    if (Array.isArray(parseErrors)) {
      if ("tree" in result) {
        if (result.tree !== null) {
          if (result.tree !== undefined) {
            if (!Array.isArray(result.tree)) parseErrors.push("MALFORMED_SHAPE: Explorer tree field is " + typeof result.tree + " (expected an array)");
          }
        }
      }
      if ("children" in result) {
        if (result.children !== null) {
          if (result.children !== undefined) {
            if (!Array.isArray(result.children)) parseErrors.push("MALFORMED_SHAPE: Explorer children field is " + typeof result.children + " (expected an array)");
          }
        }
      }
    }
    if (Array.isArray(result.tree)) return result.tree;
    if (Array.isArray(result.children)) return [result];
  }
  return null;
}

function renderExplorerNodes(nodes, parentUl, parentPath, visited, depth, counts) {
  if (!Array.isArray(nodes)) {
    counts.malformed += 1;
    return;
  }
  if (depth > 512) {
    counts.depth += 1;
    return;
  }
  const siblingNameCounts = new Map();
  for (const sibling of nodes) { if (sibling && typeof sibling === "object" && !Array.isArray(sibling)) { const siblingName = String(sibling.name || sibling.Name || sibling.path || "node"); siblingNameCounts.set(siblingName, (siblingNameCounts.get(siblingName) || 0) + 1); } }
  const siblingOccurrences = new Map();
  const siblingSeen = new Set();
  for (const node of nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      counts.malformed += 1;
      continue;
    }
    if (visited.has(node) || siblingSeen.has(node)) {
      counts.cyclic += 1;
      continue;
    }
    siblingSeen.add(node);
    visited.add(node);
    try {
      const name = sanitizeDisplayText(String(node.name || node.Name || node.path || "node"));
      const className = sanitizeDisplayText(String(node.className || node.ClassName || ""));
      const baseRef = typeof node.path === "string" && node.path ? sanitizeDisplayText(node.path) : (parentPath ? parentPath + "/" + name : name);
      const occurrence = siblingOccurrences.get(name) || 0; siblingOccurrences.set(name, occurrence + 1);
      const rawId = (node.id !== undefined && node.id !== null) ? node.id : ((node.Id !== undefined && node.Id !== null) ? node.Id : ((node.guid !== undefined && node.guid !== null) ? node.guid : node.instanceId));
      const sentRef = (siblingNameCounts.get(name) || 0) > 1 ? baseRef + "#" + occurrence : baseRef;
      const ref = (rawId !== undefined && rawId !== null && String(rawId).length > 0) ? "id:" + String(rawId) : sentRef;
      const selectionRef = (rawId !== undefined && rawId !== null && String(rawId).length > 0) ? baseRef : sentRef;
      currentExplorerKeys.add(ref);
      const li = element("li", null);
      const label = element(
        "span",
        "explorer-node" + (attachedSelection.has(ref) ? " attached" : ""),
        name + (className ? " (" + className + ")" : ""),
      );
      label.tabIndex = 0;
      if (typeof label.setAttribute === "function") {
        label.setAttribute("role", "button");
        label.setAttribute("aria-label", "Toggle attach " + name);
      }
      const toggle = () => {
        if (attachedSelection.has(ref)) {
          attachedSelection.delete(ref);
          label.classList.remove("attached");
        } else {
          attachedSelection.set(ref, { ref: selectionRef, className: className });
          label.classList.add("attached");
        }
        renderAttached();
      };
      label.addEventListener("click", toggle);
      label.addEventListener("keydown", (event) => {
        const key = event ? (event.key || event.code || "") : "";
        if (key === "Enter" || key === " " || key === "Spacebar" || key === "Space") {
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          toggle();
        }
      });
      li.appendChild(label);
      const children = Array.isArray(node.children) ? node.children : null;
      if (node.children !== undefined && node.children !== null && !Array.isArray(node.children)) counts.malformed += 1;
      if (children && children.length > 0) {
        const ul = element("ul", null);
        renderExplorerNodes(children, ul, baseRef, visited, depth + 1, counts);
        li.appendChild(ul);
      }
      parentUl.appendChild(li);
    } catch {
      counts.malformed += 1;
    } finally {
      visited.delete(node);
    }
  }
}
function seedExplorerNotLoaded() {
  if (childCount(explorerTreeEl) === 0) explorerTreeEl.appendChild(element("li", null, "No Explorer tree loaded yet \u2014 click Load Explorer tree."));
  const current = typeof explorerStatusEl.textContent === "string" ? explorerStatusEl.textContent : "";
  if (!current || current.indexOf("Click a node") === 0) explorerStatusEl.textContent = "No Explorer tree loaded yet \u2014 click Load Explorer tree.";
}

let explorerSeq = 0;
let explorerFlight = null;
async function loadExplorer() {
  const now = Date.now();
  if (explorerFlight && 50 > now - explorerFlight.startedAt) { explorerFlight.queued = true; return explorerFlight.promise; }
  const flight = { seq: ++explorerSeq, startedAt: now, queued: false, promise: null };
  flight.promise = (async () => {
    let currentSeq = flight.seq;
    for (;;) {
      await loadExplorerOnce(currentSeq);
      if (!flight.queued || currentSeq !== explorerSeq) break;
      flight.queued = false;
      currentSeq = ++explorerSeq;
    }
  })();
  explorerFlight = flight;
  const clearFlight = () => { if (explorerFlight === flight) explorerFlight = null; };
  flight.promise.then(clearFlight, clearFlight);
  return flight.promise;
}

async function loadExplorerOnce(seq) {
  const api = window.madbloxBroker;
  if (!api || typeof api.explorerTree !== "function") { explorerTreeEl.replaceChildren(); attachedSelection.clear(); renderAttached(); explorerTreeEl.appendChild(element("li", null, "No Explorer tree reported \u2014 no Explorer tree loaded (Explorer API unavailable).")); explorerStatusEl.textContent = "Explorer load failed: Explorer API unavailable in this build (window.madbloxBroker.explorerTree missing) \u2014 no Explorer tree is loaded and nothing is attached. Remedy: restart the companion with a current broker/preload build, open a place in Studio, pick its session above, then load again."; return; }
  explorerRefreshEl.disabled = true;
  try {
    const result = await api.explorerTree();
    if (seq !== undefined && seq !== explorerSeq) return;
    const parseErrors = [];
    const nodes = unwrapTree(result && result.tree, parseErrors);
    const failureDiag = result && Array.isArray(result.diagnostics) ? result.diagnostics.find((d) => d && d.code === "EXPLORER_TREE_FAILED") : null;
    explorerTreeEl.replaceChildren();
    const statusParts = [];
    if (failureDiag) {
      attachedSelection.clear();
      renderAttached();
      explorerTreeEl.appendChild(
        element("li", null, "No Explorer tree reported (open a place in Studio, then load again)."),
      );
      statusParts.push(
        "Explorer load failed: " + sanitizeDisplayText(String(failureDiag.message || "tree load failed")) +
        (failureDiag.hint ? " Hint: " + sanitizeDisplayText(String(failureDiag.hint)) : ""),
      );
    } else if (!nodes || nodes.length === 0) {
      attachedSelection.clear();
      renderAttached();
      const shapeError = parseErrors.find((e) => typeof e === "string" ? e.indexOf("MALFORMED_SHAPE:") === 0 : false);
      if (shapeError) {
        explorerTreeEl.appendChild(
          element("li", null, "Explorer tree payload malformed (MALFORMED_SHAPE) \u2014 no Explorer tree loaded."),
        );
        statusParts.push("Explorer tree malformed shape (MALFORMED_SHAPE): " + shapeError.slice("MALFORMED_SHAPE: ".length) + " This is a payload-shape fault, not an empty Explorer; no nodes are attached.");
      } else {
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
      }
    } else {
      const counts = { malformed: 0, cyclic: 0, depth: 0 };
      currentExplorerKeys = new Set();
      renderExplorerNodes(nodes, explorerTreeEl, "", new Set(), 0, counts);
      for (const attachedKey of Array.from(attachedSelection.keys())) { if (!currentExplorerKeys.has(attachedKey)) attachedSelection.delete(attachedKey); }
      renderAttached();
      const renderedZero = childCount(explorerTreeEl) === 0; if (renderedZero) { const skippedTotal = counts.malformed + counts.cyclic + counts.depth; attachedSelection.clear(); renderAttached(); explorerTreeEl.appendChild(element("li", null, "No Explorer tree reported (open a place in Studio, then load again). No nodes to attach \u2014 skipped " + skippedTotal + " malformed/cyclic/over-depth Explorer entries.")); statusParts.push("No nodes reported \u2014 skipped " + skippedTotal + " malformed/cyclic/over-depth Explorer entries; no Explorer tree is loaded with attachable nodes."); }
      if (parseErrors.length > 0) {
        statusParts.push(
          "Explorer tree loaded from a later payload part; an earlier text part failed to parse: " + parseErrors[0],
        );
      } else {
        if (!renderedZero) statusParts.push("Explorer tree loaded.");
      }
      if (counts.malformed > 0) {
        statusParts.push("Skipped " + counts.malformed + " malformed Explorer entries.");
      }
      if (counts.cyclic > 0) {
        statusParts.push("Skipped " + counts.cyclic + " cyclic/duplicated Explorer entries (cycle guard).");
      }
      if (counts.depth > 0) {
        statusParts.push("Skipped " + counts.depth + " Explorer entries beyond the depth limit.");
      }
    }
    explorerStatusEl.textContent = statusParts.join(" ");
    if (result && Array.isArray(result.diagnostics)) renderDiagnostics(result);
  } catch (error) {
    if (seq !== undefined && seq !== explorerSeq) return;
    explorerTreeEl.replaceChildren();
    attachedSelection.clear();
    renderAttached();
    explorerTreeEl.appendChild(
      element("li", null, "No Explorer tree reported \u2014 no Explorer tree loaded (load failed; previous tree cleared, nothing attached)."),
    );
    explorerStatusEl.textContent = "Explorer load failed: " + sanitizeDisplayText(String(error)) + " \u2014 no Explorer tree is loaded; previous tree cleared and nothing is attached. Open a place in Studio, enable it as an MCP server, pick its session above, then load again.";
  } finally {
    explorerRefreshEl.disabled = false;
  }
}
function clearChatPlaceholder() {
  if (!chatLogEl || !chatLogEl.children) return;
  const kept = [];
  let removed = false;
  for (const child of chatLogEl.children) { const cls = typeof child.className === "string" ? child.className : ""; if (cls.split(/\s+/).includes("chat-empty")) removed = true; else kept.push(child); }
  if (removed && typeof chatLogEl.replaceChildren === "function") chatLogEl.replaceChildren(...kept);
}
function seedChatPlaceholder() { if (chatLogEl && childCount(chatLogEl) === 0) chatLogEl.appendChild(element("p", "chat-empty", "No chat turns yet.")); }

function appendChatStep(step) {
  clearChatPlaceholder();
  const div = element("div", "chat-step");
  // Denied (allowed === false) is distinct from executor-failed (allowed
  // but not applied): gate refused it, so it never reached the executor.
  const stepFailed = step.allowed === true && (step.applied === false || (step.diagnostic ? step.diagnostic.code === "TOOL_CALL_FAILED" : false));
  const headline = !step.allowed
    ? step.toolName + " (" + step.toolClass + ") \u2014 DENIED"
    : (stepFailed ? step.toolName + " (" + step.toolClass + ") \u2014 failed (not applied)" : step.toolName + " (" + step.toolClass + ") \u2014 applied");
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
// Backend excluded a ref at send (its read failed / oversized / deadline):
// mark it stale in the attach line and drop it from future snapshots.
function markStaleFromDiagnostics(diags) {
  let changed = false;
  for (const d of diags) {
    if (!d || typeof d !== "object") continue;
    if (d.code !== "SELECTION_CONTEXT_FAILED" && d.code !== "SELECTION_CONTEXT_TOO_LARGE" && d.code !== "SELECTION_CONTEXT_DEADLINE_EXCEEDED") continue;
    const message = typeof d.message === "string" ? d.message : "";
    const greedy = message.match(/"(.+)"/);
    const captured = greedy ? greedy[1] : null;
    for (const entry of attachedSelection.entries()) {
      const value = entry[1] && typeof entry[1] === "object" ? entry[1] : null;
      const ref = value && typeof value.ref === "string" ? value.ref : entry[0];
      const matches = (captured !== null && ref === captured) || message.indexOf("\"" + ref + "\"") !== -1;
      if (matches && !(value && value.stale === true)) {
        attachedSelection.set(entry[0], { ref: ref, className: value ? value.className : undefined, stale: true });
        changed = true;
      }
    }
  }
  if (changed) renderAttached();
}

let chatSendInFlight = false;
const PROVIDER_LABEL_BY_ID = { "spawn-claude-code": "Claude Code", "spawn-codex": "Codex", "openai-compatible": "OpenAI-compatible endpoint", "fake": "Fake provider (test double)" };
(function installChatSendGuard() {
  const api = window.madbloxBroker;
  if (!api || typeof api.chatSend !== "function" || api.chatSend.__madbloxGuarded) return;
  const originalChatSend = api.chatSend.bind(api);
  const guardedChatSend = async function (payload) {
    if (chatSendInFlight) {
      return { providerText: "", steps: [], diagnostics: [{ code: "CHAT_TURN_IN_PROGRESS", severity: "error", message: "Chat send already in progress; concurrent send refused (exactly one send executes).", hint: "Wait for the in-flight turn to finish, then send again." }] };
    }
    chatSendInFlight = true;
    try { return await originalChatSend(payload); } finally { chatSendInFlight = false; }
  };
  guardedChatSend.__madbloxGuarded = true;
  api.chatSend = guardedChatSend;
})();

async function sendChat() {
  const api = window.madbloxBroker;
  if (!api || typeof api.chatSend !== "function") {
    chatStatusEl.textContent = "Chat API unavailable in this build.";
    return;
  }
  if (chatSendInFlight) {
    chatStatusEl.textContent = "Chat send refused (CHAT_TURN_IN_PROGRESS): a send is already in progress; exactly one send executes.";
    return;
  }
  const rawPrompt = typeof promptEl.value === "string" ? promptEl.value : "";
  const visiblePrompt = rawPrompt.replace(/[\x00-\x20\x7f-\x9f]/g, "").replace(BIDI_CONTROL_RE, "");
  if (!visiblePrompt) {
    chatStatusEl.textContent = "Write a prompt first.";
    return;
  }
  const prompt = rawPrompt.trim();
  sendEl.disabled = true;
  chatStatusEl.textContent = "Sending…";
  try {
    const selection = Array.from(attachedSelection.entries()).filter(function (entry) {
      const v = entry[1] && typeof entry[1] === "object" ? entry[1] : null;
      return !(v && v.stale === true);
    }).map(function (entry) {
      const value = entry[1] && typeof entry[1] === "object" ? entry[1] : { ref: entry[0], className: entry[1] };
      return { ref: value.ref, className: value.className || undefined };
    });
    const result = await api.chatSend({ prompt: prompt, selection: selection });
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      chatStatusEl.textContent =
        "Chat failed: no result returned (status unknown — the turn may not have run).";
      return;
    }
    if (result && result.providerText) {
      clearChatPlaceholder();
      chatLogEl.appendChild(element("p", null, result.providerText));
    }
    const steps = result && Array.isArray(result.steps) ? result.steps : [];
    for (const step of steps) {
      if (step && typeof step === "object") appendChatStep(step);
    }
    const diags = result && Array.isArray(result.diagnostics) ? result.diagnostics : [];
    let errorDiagText = null;
    const warnTexts = [];
    const stepDiagTexts = new Set();
    for (const step of steps) { if (step && step.diagnostic) stepDiagTexts.add(step.diagnostic.code + ": " + step.diagnostic.message); }
    for (const d of diags) {
      if (!d || typeof d !== "object") continue;
      const isError = d.severity === "error" || d.code === "PROVIDER_NOT_CONFIGURED" || d.code === "PROVIDER_TURN_FAILED";
      const isWarn = d.severity === "warn";
      if (!isError && !isWarn) continue;
      const diagText = d.code + ": " + d.message + " Hint: " + d.hint;
      if (!stepDiagTexts.has(d.code + ": " + d.message)) {
        clearChatPlaceholder();
        chatLogEl.appendChild(element("p", "diag diag-" + (d.severity || (isError ? "error" : "warn")), diagText));
      }
      if (isError) errorDiagText = diagText;
      else warnTexts.push(diagText);
    }
    markStaleFromDiagnostics(diags);
    if (result && typeof result.providerId === "string" && result.providerAnswered === true) {
      const answeredLabel = PROVIDER_LABEL_BY_ID[result.providerId];
      const providerLabelEl = document.getElementById("provider-label");
      if (answeredLabel && providerLabelEl) providerLabelEl.textContent = "Current agent: " + answeredLabel;
    }
    if (errorDiagText) {
      chatStatusEl.textContent = sanitizeDisplayText(errorDiagText);
      return;
    }
    if (warnTexts.length > 0) {
      chatStatusEl.textContent = sanitizeDisplayText("Turn complete with " + warnTexts.length + " warning(s) — not a clean success: " + warnTexts.join(" | "));
      return;
    }
    chatStatusEl.textContent = steps.length > 0 ? "Turn complete." : "Turn complete (no tool calls proposed).";
  } catch (error) {
    chatStatusEl.textContent = sanitizeDisplayText("Chat failed: " + String(error));
  } finally {
    sendEl.disabled = false;
  }
}

function showApprovalRequest(request) {
  currentApprovalRequest = request;
  pendingApprovalId = request.id;
  const rawTimeout = request.timeoutMs;
  const validTimeout = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && Number.isInteger(rawTimeout) && rawTimeout > 0;
  const shownSeconds = validTimeout ? Math.round(rawTimeout / 1000) : 0;
  approvalSummaryEl.textContent = sanitizeDisplayText(
    request.toolName + " (" + request.toolClass + ")" +
    (request.summary ? "\n" + request.summary : "") +
    "\n(Approve within " + shownSeconds + "s or it is denied.)" +
    (validTimeout ? "" : "\n(expired \u2014 denied: TOOL_APPROVAL_TIMEOUT; no valid countdown remains, so this prompt is already expired and must be re-proposed.)") +
    (approvalQueue.length > 0 ? "\n(" + approvalQueue.length + " more approval(s) queued)" : "")
  );
  approvalPromptEl.hidden = false;
  currentApprovalExpired = !validTimeout && typeof rawTimeout === "number";
  approvalApproveEl.disabled = currentApprovalExpired;
  approvalDenyEl.disabled = currentApprovalExpired;
  if (approvalPromptEl.classList && typeof approvalPromptEl.classList.remove === "function") approvalPromptEl.classList.remove("approval-expired");
  if (currentApprovalExpired && approvalPromptEl.classList && typeof approvalPromptEl.classList.add === "function") approvalPromptEl.classList.add("approval-expired");
}

function showNextApproval() {
  const next = approvalQueue.length > 0 ? approvalQueue.shift() : null;
  if (!next) {
    currentApprovalRequest = null;
    pendingApprovalId = null;
    currentApprovalExpired = false;
    approvalPromptEl.hidden = true;
    return;
  }
  showApprovalRequest(next);
}
function markApprovalExpired(id, code) {
  const expiryCode = typeof code === "string" && code ? code : "TOOL_APPROVAL_TIMEOUT";
  if (currentApprovalRequest === null || pendingApprovalId === null) return;
  if (id !== null && id !== undefined && String(id) !== String(pendingApprovalId)) return;
  currentApprovalExpired = true; approvalPromptEl.hidden = false; approvalApproveEl.disabled = true; approvalDenyEl.disabled = true; if (approvalPromptEl.classList && typeof approvalPromptEl.classList.add === "function") approvalPromptEl.classList.add("approval-expired");
  const summary = typeof approvalSummaryEl.textContent === "string" ? approvalSummaryEl.textContent : "";
  if (summary.indexOf("expired") === -1) approvalSummaryEl.textContent = summary + "\n(expired \u2014 denied: " + expiryCode + "; this prompt is no longer decidable, re-propose the call for a fresh prompt.)";
  chatStatusEl.textContent = sanitizeDisplayText("Approval expired (" + expiryCode + ") \u2014 the prompt shown is expired and denied; it stays open refusing until a fresh prompt replaces it.");
}

let approvalDecisionInFlight = false;

function decideApproval(allowed) {
  const api = window.madbloxBroker;
  const id = pendingApprovalId;
  if (currentApprovalExpired && id !== null && (!api || typeof api.approvalDecision !== "function")) { approvalPromptEl.hidden = false; chatStatusEl.textContent = sanitizeDisplayText("Approval decision refused (TOOL_APPROVAL_TIMEOUT): the prompt is expired and denied \u2014 re-propose the tool call for a fresh prompt."); return Promise.resolve(); }
  if (id !== null) {
    if (!api || typeof api.approvalDecision !== "function") {
      approvalPromptEl.hidden = false;
      chatStatusEl.textContent = sanitizeDisplayText("Approval decision refused (APPROVAL_DECISION_UNAVAILABLE): the decision API is unavailable in this build (window.madbloxBroker.approvalDecision missing) \u2014 the prompt stays open and nothing was decided; restart with a current broker/preload build.");
      return Promise.resolve();
    }
  }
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
          if (code === "TOOL_APPROVAL_TIMEOUT") {
            currentApprovalExpired = true;
            approvalPromptEl.hidden = false;
            approvalApproveEl.disabled = true;
            approvalDenyEl.disabled = true;
            if (approvalPromptEl.classList && typeof approvalPromptEl.classList.add === "function") approvalPromptEl.classList.add("approval-expired");
            chatStatusEl.textContent = sanitizeDisplayText("Approval expired (TOOL_APPROVAL_TIMEOUT) \u2014 denied: the gate deadline passed, so this click was not accepted as approval (main/gate outcome denied); the prompt stays open refusing \u2014 re-propose the call for a fresh prompt.");
            return;
          }
          if (approvalQueue.length > 0) {
            // The decided prompt is dead and a live prompt is queued:
            // advance instead of stranding the user on the dead prompt.
            currentApprovalRequest = null;
            pendingApprovalId = null;
            showNextApproval();
            chatStatusEl.textContent = sanitizeDisplayText(
              "Approval decision refused (" + code + "): that prompt was stale or unknown and is closed; the next queued prompt is now shown.");
          } else {
            approvalPromptEl.hidden = false;
            if (currentApprovalExpired) { approvalApproveEl.disabled = true; approvalDenyEl.disabled = true; }
            chatStatusEl.textContent = sanitizeDisplayText(
              "Approval decision refused (" + code + "): the prompt is still open \u2014 decide the prompt currently shown, or re-propose the call if it timed out.");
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
        if (currentApprovalExpired) { approvalApproveEl.disabled = true; approvalDenyEl.disabled = true; }
        chatStatusEl.textContent = sanitizeDisplayText(
          "Approval decision failed: " + String(error) + " \u2014 the prompt is still open; try again or it will time out denied.");
      });
  }
  currentApprovalRequest = null;
  pendingApprovalId = null;
  showNextApproval();
  return Promise.resolve();
}

explorerRefreshEl.addEventListener("click", () => { void loadExplorer(); });
sendEl.addEventListener("click", () => { void sendChat(); });
promptEl.addEventListener("keydown", (event) => { if (event && event.key === "Enter" && !event.shiftKey) { if (typeof event.preventDefault === "function") event.preventDefault(); void sendChat(); } });
approvalApproveEl.addEventListener("click", () => decideApproval(true));
approvalDenyEl.addEventListener("click", () => decideApproval(false));
modeEl.addEventListener("change", async () => { const api = window.madbloxBroker; const revertMode = (reason) => { modeEl.value = lastApprovalMode || (lastSnapshot && lastSnapshot.approvalMode) || "read_only"; chatStatusEl.textContent = sanitizeDisplayText("Approval mode change failed: " + reason + " \u2014 reverted to " + modeEl.value + " (the gate mode is unchanged). Refresh to resync."); }; if (!api || typeof api.setApprovalMode !== "function") { modeEl.disabled = true; revertMode("approval-mode API unavailable in this build (window.madbloxBroker.setApprovalMode missing)"); return; } try { const result = await api.setApprovalMode(modeEl.value); if (result && result.approvalMode && result.ok !== false) { modeEl.value = result.approvalMode; lastApprovalMode = result.approvalMode; modeEl.disabled = false; if (result.approvalMode === "read_only" && currentApprovalRequest !== null) markApprovalExpired(pendingApprovalId, "TOOL_WRITE_DENIED_READ_ONLY"); } else { revertMode("broker returned no confirmed approval mode" + (result && result.code ? " (" + result.code + ")" : "")); } } catch (error) { revertMode(String(error)); } });

if (window.madbloxBroker && typeof window.madbloxBroker.onApprovalRequest === "function") {
  window.madbloxBroker.onApprovalRequest(function (request) {
    if (!request || typeof request !== "object") return;
    approvalQueue.push(request);
    if (currentApprovalRequest === null || currentApprovalExpired) {
      showNextApproval();
    } else {
      showApprovalRequest(currentApprovalRequest);
    }
  });
}
if (window.madbloxBroker && typeof window.madbloxBroker.onApprovalExpired === "function") { window.madbloxBroker.onApprovalExpired(function (payload) { const id = payload && typeof payload === "object" ? payload.id : payload; const code = payload && typeof payload === "object" ? payload.code : null; markApprovalExpired(id, code); }); }
seedExplorerNotLoaded(); seedChatPlaceholder();

renderAttached();
