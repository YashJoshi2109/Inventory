/**
 * What this copy of the ledger says about where its data lives and what
 * leaves the device -- worked out from the runtime it is actually in, never
 * a fixed slogan. The same bundle runs as the lab program (host.py or the
 * desktop program, CSV files on disk), as a bare browser tab with no program
 * behind it, and as the phone build (browser storage, synced to the cloud);
 * a sentence that is true in one of them is false in another.
 *
 * Pure, so app/__tests__/runtimeStory.test.ts holds each runtime to its words.
 */
export interface RuntimeFacts {
  /** The installable phone build. */
  pwa: boolean;
  /** A lab program (host.py or the desktop program) is writing the CSV files. */
  hasHost: boolean;
  /** The desktop program, which can also sync to the cloud. */
  desktop: boolean;
  /** This device holds a cloud token, so it copies rows to the cloud when online. */
  cloudOn: boolean;
  /** The shared sync folder, "" when none is set. */
  syncFolder: string;
  /** The browser's view of the network (phone build). */
  online?: boolean;
}

export interface RuntimeStory {
  /** The name gate's eyebrow, e.g. "SEAR Lab · offline". */
  eyebrow: string;
  /** The sidebar's subtitle. */
  sidebar: string;
  /** The name gate's sentence about where the record is and what leaves. */
  record: string;
  /** The top bar's pill. */
  pill: string;
  pillTone: "success" | "warning";
}

export function runtimeStory(f: RuntimeFacts): RuntimeStory {
  if (f.pwa) {
    return {
      eyebrow: f.cloudOn ? "SEAR Lab · this device + cloud" : "SEAR Lab · this device",
      sidebar: "Inventory Ledger · this device",
      record: f.cloudOn
        ? "Scans are stored on this device, in this browser, and copied to the cloud whenever it is online."
        : "Scans are stored on this device, in this browser. Connect to the cloud on the Sync tab to copy them there.",
      pill: !f.online ? "Offline · on this device" : f.cloudOn ? "Online · cloud sync" : "Online · cloud not connected",
      pillTone: f.online && f.cloudOn ? "success" : "warning",
    };
  }
  if (!f.hasHost) {
    return {
      eyebrow: "SEAR Lab · browser only",
      sidebar: "Inventory Ledger · browser only",
      record: "No lab program found: scans are kept in this browser only, not in CSV files. "
        + "Start the program to keep them on disk.",
      pill: "No host · browser only",
      pillTone: "warning",
    };
  }
  if (f.desktop && f.cloudOn) {
    return {
      eyebrow: "SEAR Lab · offline-first + cloud",
      sidebar: "Inventory Ledger · CSV + cloud",
      record: "The record is two CSV files next to the program"
        + (f.syncFolder ? ", also copied to the shared sync folder" : "")
        + ". Cloud sync is on: they are also copied to the cloud whenever this computer is online.",
      pill: "CSV on disk · cloud on",
      pillTone: "success",
    };
  }
  return {
    eyebrow: "SEAR Lab · offline",
    sidebar: "Inventory Ledger · offline",
    record: "The record is two CSV files next to the program. "
      + (f.syncFolder
        ? "Nothing leaves this computer except the copies written to the shared sync folder."
        : "Nothing leaves this computer."),
    pill: "Offline · host connected",
    pillTone: "success",
  };
}
