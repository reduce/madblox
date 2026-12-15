import { contextBridge, ipcRenderer } from "electron";

/**
 * Preload bridge: exposes the broker/chat IPC surface to the renderer.
 * No filesystem, no Node, no arbitrary IPC channels. Approval prompts
 * arrive push-style (chat:approval-request); the renderer answers via
 * approvalDecision, and the main process treats a missing answer
 * (timeout / window closed) as a denial.
 */
contextBridge.exposeInMainWorld("madbloxBroker", {
  diagnostics: () => ipcRenderer.invoke("broker:diagnostics"),
  sessions: () => ipcRenderer.invoke("broker:sessions"),
  tools: () => ipcRenderer.invoke("broker:tools"),
  select: (studioId: string) => ipcRenderer.invoke("broker:select", studioId),
  refresh: () => ipcRenderer.invoke("broker:refresh"),
  chatSend: (payload: { prompt: string; selection: { ref: string; className?: string }[] }) =>
    ipcRenderer.invoke("chat:send", payload),
  explorerTree: () => ipcRenderer.invoke("explorer:tree"),
  setApprovalMode: (mode: string) => ipcRenderer.invoke("chat:set-mode", mode),
  approvalDecision: (id: string, allowed: boolean) =>
    ipcRenderer.invoke("chat:approval-decision", id, allowed),
  onApprovalRequest: (callback: (request: unknown) => void) => {
    const listener = (_event: unknown, request: unknown) => callback(request);
    ipcRenderer.on("chat:approval-request", listener as never);
    return () => ipcRenderer.removeListener("chat:approval-request", listener as never);
  },
  onApprovalExpired: (callback: (payload: unknown) => void) => { const listener = (_event: unknown, payload: unknown) => callback(payload); ipcRenderer.on("chat:approval-expired", listener as never); return () => ipcRenderer.removeListener("chat:approval-expired", listener as never); },
});
