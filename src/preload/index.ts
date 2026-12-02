import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("bridge", {
  status: () => ipcRenderer.invoke("bridge:status"),
  rotateCode: () => ipcRenderer.invoke("bridge:rotate-code"),
  unpair: () => ipcRenderer.invoke("bridge:unpair"),
  openLog: () => ipcRenderer.invoke("bridge:open-log"),
  openDoubao: () => ipcRenderer.invoke("bridge:open-doubao"),
});
