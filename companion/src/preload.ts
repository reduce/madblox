import { contextBridge, ipcRenderer } from "electron";

/**
 * Preload bridge: exposes the broker's read-only IPC surface to the
 * renderer. No filesystem, no Node, no arbitrary IPC channels.
 */
contextBridge.exposeInMainWorld("madbloxBroker", {
  diagnostics: () => ipcRenderer.invoke("broker:diagnostics"),
  sessions: () => ipcRenderer.invoke("broker:sessions"),
  tools: () => ipcRenderer.invoke("broker:tools"),
  select: (studioId: string) => ipcRenderer.invoke("broker:select", studioId),
  refresh: () => ipcRenderer.invoke("broker:refresh"),
});
