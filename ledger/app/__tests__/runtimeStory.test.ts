/**
 * What the ledger says about where its data lives and what leaves the device,
 * per runtime. Each claim must be true in the runtime that shows it: "nothing
 * leaves this computer" only where nothing does.
 */
import { describe, it, expect } from "vitest";
import { runtimeStory, type RuntimeFacts } from "../runtimeStory.ts";

const lab: RuntimeFacts = { pwa: false, hasHost: true, desktop: false, cloudOn: false, syncFolder: "" };

describe("runtimeStory", () => {
  it("lab program, no folder, no cloud: CSV beside the program, nothing leaves", () => {
    const s = runtimeStory(lab);
    expect(s.record).toBe("The record is two CSV files next to the program. Nothing leaves this computer.");
    expect(s.eyebrow).toBe("SEAR Lab · offline");
    expect(s.pill).toBe("Offline · host connected");
  });

  it("lab program with a sync folder: names the folder as the one thing that leaves", () => {
    const s = runtimeStory({ ...lab, desktop: true, syncFolder: "C:\\OneDrive\\RAID_Ledger_Sync" });
    expect(s.record).toContain("CSV files next to the program");
    expect(s.record).toContain("Nothing leaves this computer except the copies written to the shared sync folder.");
  });

  it("desktop with cloud sync on: CSV here, also copied to the cloud; never 'nothing leaves'", () => {
    for (const syncFolder of ["", "/Users/lab/OneDrive/RAID"]) {
      const s = runtimeStory({ ...lab, desktop: true, cloudOn: true, syncFolder });
      expect(s.record).toContain("CSV files next to the program");
      expect(s.record).toContain("copied to the cloud whenever this computer is online");
      expect(s.record).not.toMatch(/nothing leaves/i);
      expect(`${s.eyebrow} ${s.sidebar} ${s.pill}`).not.toMatch(/\boffline\b(?!-first)/i);
      if (syncFolder) expect(s.record).toContain("shared sync folder");
    }
  });

  it("phone build: stored on this device, copied to the cloud when connected; no CSV, no 'computer'", () => {
    const off = runtimeStory({ pwa: true, hasHost: false, desktop: false, cloudOn: false, syncFolder: "", online: true });
    const on = runtimeStory({ pwa: true, hasHost: false, desktop: false, cloudOn: true, syncFolder: "", online: true });
    const plane = runtimeStory({ pwa: true, hasHost: false, desktop: false, cloudOn: true, syncFolder: "", online: false });
    for (const s of [off, on, plane]) {
      expect(s.record).toContain("stored on this device");
      expect(s.record).not.toMatch(/CSV|nothing leaves|computer/i);
      expect(s.eyebrow).not.toMatch(/offline/i);
    }
    expect(on.record).toContain("copied to the cloud");
    expect(on.pill).toBe("Online · cloud sync");
    expect(off.pill).toBe("Online · cloud not connected");
    expect(plane.pill).toBe("Offline · on this device");
  });

  it("a browser tab with no program: says the data is in this browser only, not in CSV files", () => {
    const s = runtimeStory({ pwa: false, hasHost: false, desktop: false, cloudOn: false, syncFolder: "" });
    expect(s.record).toContain("in this browser only, not in CSV files");
    expect(s.pill).toBe("No host · browser only");
    expect(s.pillTone).toBe("warning");
  });
});
