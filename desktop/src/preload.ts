/**
 * The renderer's only door to the main process.
 *
 * Runs sandboxed with context isolation, so it can reach `electron`'s
 * contextBridge and ipcRenderer and nothing else. It exposes exactly the
 * DesktopApi the ledger's bridge expects (ledger/bridge/desktop.ts), one
 * invoke per method: no ipcRenderer, no generic send, no event emitter, no
 * file paths chosen by the page beyond the sync-folder path the user typed.
 * The cloud calls carry a password once (connect) and bring back only status:
 * the device token stays in the main process.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopApi } from "../../ledger/bridge/desktop.ts";
import { CH } from "./channels.ts";

const api: DesktopApi = {
  transport: "electron",
  meta: () => ipcRenderer.invoke(CH.meta),
  readAll: () => ipcRenderer.invoke(CH.readAll),
  write: (rows) => ipcRenderer.invoke(CH.write, rows),
  verifyPin: (pin) => ipcRenderer.invoke(CH.verifyPin, pin),
  syncStatus: () => ipcRenderer.invoke(CH.syncStatus),
  setSyncFolder: (path) => ipcRenderer.invoke(CH.setSyncFolder, path),
  pickSyncFolder: () => ipcRenderer.invoke(CH.pickSyncFolder),
  sync: () => ipcRenderer.invoke(CH.sync),
  readShared: () => ipcRenderer.invoke(CH.readShared),
  publishCheckpoint: (pin, files) => ipcRenderer.invoke(CH.publishCheckpoint, pin, files),
  cloudStatus: () => ipcRenderer.invoke(CH.cloudStatus),
  cloudConnect: (username, password, label) => ipcRenderer.invoke(CH.cloudConnect, username, password, label),
  cloudDisconnect: () => ipcRenderer.invoke(CH.cloudDisconnect),
  cloudSync: () => ipcRenderer.invoke(CH.cloudSync),
  rfidStatus: () => ipcRenderer.invoke(CH.rfidStatus),
  rfidTake: () => ipcRenderer.invoke(CH.rfidTake),
  rfidAck: (throughId) => ipcRenderer.invoke(CH.rfidAck, throughId),
  rfidArchive: (rows) => ipcRenderer.invoke(CH.rfidArchive, rows),
  rfidSettings: () => ipcRenderer.invoke(CH.rfidSettings),
  rfidSaveSettings: (settings, pin) => ipcRenderer.invoke(CH.rfidSaveSettings, settings, pin),
  rfidConfigure: (change, pin) => ipcRenderer.invoke(CH.rfidConfigure, change, pin),
  rfidPushKey: (pin) => ipcRenderer.invoke(CH.rfidPushKey, pin),
  adminSession: (pin) => ipcRenderer.invoke(CH.adminSession, pin),
  adminSessionClose: () => ipcRenderer.invoke(CH.adminSessionClose),
  adminSessionTouch: (token) => ipcRenderer.invoke(CH.adminSessionTouch, token),
};

contextBridge.exposeInMainWorld("ledgerDesktop", Object.freeze(api));
