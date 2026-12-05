/**
 * Preload for the Set Admin PIN window: two calls, nothing else. The PIN goes
 * to the main process, which hashes it into config.ini; nothing comes back
 * but ok or a message.
 */
import { contextBridge, ipcRenderer } from "electron";
import { CH } from "./channels.ts";

contextBridge.exposeInMainWorld("pinDialog", Object.freeze({
  info: (): Promise<{ isSet: boolean }> => ipcRenderer.invoke(CH.pinDialogInfo),
  change: (current: string, next: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke(CH.changePin, current, next),
}));
