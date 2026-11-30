import { contextBridge, ipcRenderer } from "electron";

export interface WbRpcEvent {
  name: string;
  payload: unknown;
  at: number;
}

const bridge = {
  rpc: (method: string, params?: unknown): Promise<unknown> => ipcRenderer.invoke("wb:rpc", method, params),
  onEvent: (listener: (event: WbRpcEvent) => void): (() => void) => {
    const handler = (_event: unknown, payload: WbRpcEvent) => listener(payload);
    ipcRenderer.on("wb:event", handler);
    return () => {
      ipcRenderer.removeListener("wb:event", handler);
    };
  },
  mediaUrl: (absPath: string): string => `wb-media://local?path=${encodeURIComponent(String(absPath))}`,
  shell: {
    platform: process.platform,
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  },
};

contextBridge.exposeInMainWorld("wbDesktop", bridge);
