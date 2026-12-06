/**
 * IPC channel names, one per DesktopApi method (ledger/bridge/desktop.ts).
 * Shared by the preload script and the main process so the two cannot drift.
 */
export const CH = {
  meta: "ledger:meta",
  readAll: "ledger:read-all",
  write: "ledger:write",
  verifyPin: "ledger:verify-pin",
  syncStatus: "ledger:sync-status",
  setSyncFolder: "ledger:set-sync-folder",
  pickSyncFolder: "ledger:pick-sync-folder",
  sync: "ledger:sync",
  readShared: "ledger:read-shared",
  publishCheckpoint: "ledger:publish-checkpoint",
  cloudStatus: "cloud:status",
  cloudConnect: "cloud:connect",
  cloudDisconnect: "cloud:disconnect",
  cloudSync: "cloud:sync",
  rfidStatus: "rfid:status",
  rfidTake: "rfid:take",
  rfidAck: "rfid:ack",
  rfidArchive: "rfid:archive",
  rfidSettings: "rfid:settings",
  rfidSaveSettings: "rfid:save-settings",
  rfidConfigure: "rfid:configure",
  rfidPushKey: "rfid:push-key",
  adminSession: "admin:session",
  adminSessionClose: "admin:session-close",
  adminSessionTouch: "admin:session-touch",
  /** The Set Admin PIN window's one call. */
  changePin: "pin:change",
  pinDialogInfo: "pin:info",
} as const;
