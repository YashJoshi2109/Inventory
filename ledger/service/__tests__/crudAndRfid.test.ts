/**
 * Item CRUD, relabel, the cycle count's missing verdict and the RFID inputs,
 * through the service the UI calls. Every assertion is on rows in the store:
 * what these flows write is what the cloud ingester will apply, so the row
 * shapes are the contract under test.
 */
import { describe, expect, it } from "vitest";
import { AdminRefusedError, ItemDraftError, LedgerService } from "../ledgerService.ts";
import { DEFAULT_CONFIG, type ReaderChannel, type ReaderInput, type ReaderStatus } from "../types.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";
import { MemoryRawArchive, MemoryRfidSettings } from "../../store/rfid.ts";
import { EVENT_COLUMNS, EVENT_TYPES, ITEM_ACTIONS, ITEM_COLUMNS } from "../../core/schema.ts";

const PIN = "2468";
const GTIN = "00614141123452";

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function station(opts: { reader?: ReaderChannel } = {}) {
  let ms = Date.UTC(2026, 11, 6, 9, 0, 0);
  const iso = () => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const store = new MemoryLedgerStore({ deviceId: "INV-FA7535", now: iso });
  const raw = new MemoryRawArchive();
  const settings = new MemoryRfidSettings();
  const service = new LedgerService({
    store, rawArchive: raw, rfidSettings: settings, reader: opts.reader,
    config: { ...DEFAULT_CONFIG, adminPinSha256: await sha256(PIN) },
    now: () => ms,
  });
  service.setUser("maria");
  return { service, store, raw, settings, advance: (s: number) => { ms += s * 1000; } };
}

/** Every row any flow writes must be a canonical manual section 2 row. */
async function expectCanonical(store: MemoryLedgerStore) {
  for (const r of await store.getItems()) {
    expect(Object.keys(r)).toEqual([...ITEM_COLUMNS]);
    expect(ITEM_ACTIONS as readonly string[]).toContain(r.action);
  }
  for (const r of await store.getEvents()) {
    expect(Object.keys(r)).toEqual([...EVENT_COLUMNS]);
    expect(EVENT_TYPES as readonly string[]).toContain(r.event_type);
    expect(r.event_id).toBe(`${r.device_id}-${r.seq.padStart(6, "0")}`);
  }
}

describe("item CRUD", () => {
  it("creates with an install-scoped id, validates per field, and writes nothing on refusal", async () => {
    const { service, store } = await station();
    const a = await service.addItem({ description: "NMC 21700 Cell", category: "Cables and power", gtin: "614141123452" });
    expect(a).toMatchObject({ item_id: "ITM-FA7535-0001", action: "add", gtin: GTIN, user: "maria" });
    const err = await service.addItem({ description: "", gtin: "614141123453" }).catch((e) => e);
    expect(err).toBeInstanceOf(ItemDraftError);
    expect((err as ItemDraftError).errors.map((e) => e.field)).toEqual(["description", "gtin"]);
    expect(await store.getItems()).toHaveLength(1);
    await expectCanonical(store);
  });

  it("revise, retire and restore are admin-gated rows; a retired item is kept, never removed", async () => {
    const { service, store } = await station();
    const a = await service.addItem({ description: "Oscilloscope", serial_number: "T-0010" });
    await expect(service.reviseItem(a.item_id, { description: "x" })).rejects.toBeInstanceOf(AdminRefusedError);
    await expect(service.reviseItem(a.item_id, { description: "x" }, { pin: "0000" })).rejects.toThrow(/wrong|PIN/i);

    await service.reviseItem(a.item_id, { description: "Oscilloscope, 4 channel" }, { pin: PIN });
    await expect(service.retireItem(a.item_id, " ", { pin: PIN })).rejects.toThrow(/say why/);
    await service.retireItem(a.item_id, "sent for repair", { pin: PIN });
    await expect(service.reviseItem(a.item_id, { description: "y" }, { pin: PIN })).rejects.toThrow(/retired/);
    expect((await service.getStatus()).rows[0].status_label).toBe("RETIRED");
    await service.restoreItem(a.item_id, "back from repair", { pin: PIN });

    const items = await store.getItems();
    expect(items.map((r) => [r.action, r.description])).toEqual([
      ["add", "Oscilloscope"], ["revise", "Oscilloscope, 4 channel"],
      ["retire", "Oscilloscope, 4 channel"], ["revise", "Oscilloscope, 4 channel"],
    ]);
    const commands = (await store.getEvents()).map((e) => [e.event_type, e.command_context, e.value, e.notes]);
    expect(commands).toEqual([
      ["command", "retire", a.item_id, `item_id=${a.item_id}; sent for repair`],
      ["command", "restore", a.item_id, `item_id=${a.item_id}; back from repair`],
    ]);
    expect((await service.getStatus()).rows[0].status_label).toBe("never seen");
    await expectCanonical(store);
  });

  it("refuses a revision that would give an item another item's serial", async () => {
    const { service } = await station();
    await service.addItem({ description: "A", serial_number: "T-0001" });
    const b = await service.addItem({ description: "B", serial_number: "T-0002" });
    await expect(service.reviseItem(b.item_id, { serial_number: "T-0001" }, { pin: PIN })).rejects.toThrow(/already identifies/);
  });

  it("relabels a temporary label to its RFID tag; both codes then find the item", async () => {
    const { service, store } = await station();
    const a = await service.addItem({ description: "Multimeter", serial_number: "T-0042" });
    const preview = await service.previewRelabel("T-0042", "E28011700000020F1AD9C0A1");
    expect(preview).toMatchObject({ field: "epc", from: "T-0042" });
    await expect(service.relabelItem("T-0042", "E28011700000020F1AD9C0A1")).rejects.toBeInstanceOf(AdminRefusedError);
    const { row } = await service.relabelItem("T-0042", "E28011700000020F1AD9C0A1", { pin: PIN });
    expect(row).toMatchObject({ item_id: a.item_id, action: "revise", serial_number: "T-0042", epc: "E28011700000020F1AD9C0A1" });
    expect((await store.getEvents()).at(-1)).toMatchObject({
      event_type: "command", command_context: "relabel", value: "E28011700000020F1AD9C0A1",
      notes: `item_id=${a.item_id}; from=T-0042; epc=E28011700000020F1AD9C0A1`,
    });
    expect(service.classify("E28011700000020F1AD9C0A1").kind).toBe("epc");
    await service.scan("LOC-BACK-A1");
    await service.scan("E28011700000020F1AD9C0A1");
    expect((await service.getStatus()).rows[0].status).toBe("on-shelf-LOC-BACK-A1");
    const history = await service.getItemHistory(a.item_id);
    expect(history.itemRows).toHaveLength(2);
    expect(history.entries.map((e) => e.kind)).toEqual(["scan", "command"]);
    await expectCanonical(store);
  });
});

describe("cycle count", () => {
  it("CMD-DONE shows the summary first, then commit marks the unscanned missing", async () => {
    const { service, store, advance } = await station();
    for (const [d, s] of [["A", "T-0001"], ["B", "T-0002"], ["C", "T-0003"]]) await service.addItem({ description: d, serial_number: s });
    await service.scan("LOC-BACK-A1");
    await service.scan("T-0001");
    await service.scan("LOC-BACK-A1");
    await service.scan("T-0002");
    advance(120);
    await service.scan("LOC-BACK-A1");
    expect((await service.scan("CMD-CYCLE-COUNT")).result).toBe("mode");
    await service.scan("T-0001");
    await service.scan("T-0003");
    await service.scan("NOT-AN-ITEM");
    const before = (await store.getEvents()).length;
    const done = await service.scan("CMD-DONE");
    expect(done.result).toBe("count-summary");
    if (done.result !== "count-summary") return;
    expect(done.summary.missing.map((r) => r.description)).toEqual(["B"]);
    expect(done.summary.surprises.map((r) => r.description)).toEqual(["C"]);
    expect(done.summary.unknown).toEqual(["NOT-AN-ITEM"]);
    expect((await store.getEvents()).length).toBe(before);
    expect(service.getMode()?.command).toBe("cycle-count");

    const committed = await service.commitCount();
    expect(committed.missing).toHaveLength(1);
    const tail = (await store.getEvents()).slice(-2);
    expect(tail.map((e) => [e.event_type, e.command_context, e.location_context])).toEqual([
      ["command", "missing", "LOC-BACK-A1"], ["command", "done", "LOC-BACK-A1"],
    ]);
    expect(tail[1].notes).toBe("2 counted; 1 missing");
    expect(service.getMode()).toBeNull();
    const b = (await service.getStatus()).rows.find((r) => r.description === "B")!;
    expect(b.status_label).toBe("missing from Back shelves A-1 (cycle count)");
    await expect(service.commitCount()).rejects.toThrow(/no cycle count/);
    await expectCanonical(store);
  });
});

describe("handheld fields on a scan (gap 9)", () => {
  it("keeps reader, antenna, RSSI, count and window; the TID goes to notes", async () => {
    const { service, store } = await station();
    await service.scan("E28011700000020F1AD9C0A1", {
      handheld: {
        reader_id: "unitech-rp902-01", antenna_id: "ANT-01", tid: "e2801170200000001", avg_rssi_dbm: -52.25,
        read_count: 7, window_start_utc: "2026-12-06T09:00:00Z", window_end_utc: "2026-12-06T09:00:02.500Z",
      },
    });
    expect((await store.getEvents())[0]).toMatchObject({
      event_type: "epc", reader_id: "unitech-rp902-01", antenna_id: "1", avg_rssi_dbm: "-52.2", read_count: "7",
      window_start_utc: "2026-12-06T09:00:00Z", window_end_utc: "2026-12-06T09:00:02Z", notes: "tid=E2801170200000001",
    });
  });

  it("refuses a scan whose handheld fields are not measurements, writing nothing", async () => {
    const { service, store } = await station();
    await expect(service.scan("E28011700000020F1AD9C0A1", { handheld: { avg_rssi_dbm: "loud" } })).rejects.toThrow(/RSSI/);
    await expect(service.scan("E28011700000020F1AD9C0A1", { handheld: { read_count: 0 } })).rejects.toThrow(/read_count/);
    expect(await store.getEvents()).toEqual([]);
  });
});

describe("RFID batch import", () => {
  const session = () => {
    const lines = ["// ItemTest", "Timestamp,EPC,TID,Antenna,RSSI"];
    const start = Date.UTC(2026, 11, 5, 10, 0, 0);
    for (let s = 0; s < 30; s++) {
      for (let k = 0; k < 4; k++) lines.push(`${new Date(start + s * 1000 + k * 200).toISOString()},A02A061028A202123A020401,,${s < 12 ? 1 : 3},-48`);
    }
    lines.push("bad,row");
    return lines.join("\n");
  };

  it("previews with line-numbered problems, then writes observations and archives raw reads", async () => {
    const { service, store, raw } = await station();
    const preview = await service.previewRfidImport(session(), {});
    expect(preview.problems).toEqual([{ line: 123, message: "'row' is not a 24-hex-digit EPC" }]);
    expect(preview.plan?.moves).toBe(1);
    expect(await store.getEvents()).toEqual([]);
    const result = await service.importRfidBatch(session(), {});
    expect(result.written).toBe(2);
    const rows = await store.getEvents();
    expect(rows.map((r) => [r.notes, r.location_context, r.user])).toEqual([
      ["appeared", "LOC-ZONE-A", "maria"], ["moved", "LOC-ZONE-C", "maria"],
    ]);
    expect(raw.rows).toHaveLength(120);
    const movement = await service.getMovement();
    expect(movement.recentMoves).toHaveLength(1);
    expect(movement.tags[0]).toMatchObject({ zone: "LOC-ZONE-C", lastKind: "moved" });
    await expectCanonical(store);
  });

  it("refuses a Zebra summary with no zone, and any file without an operator", async () => {
    const { service } = await station();
    const zebra = "none,TAG,COUNT,RSSI\nnone,A02A061028A202123A020201,212,-54.2\n";
    expect((await service.previewRfidImport(zebra, {})).error).toMatch(/choose the zone/);
    await expect(service.importRfidBatch(zebra, {})).rejects.toThrow(/choose the zone/);
    expect((await service.importRfidBatch(zebra, { zone: "LOC-ZONE-D" })).written).toBe(1);
  });
});

describe("RFID settings", () => {
  it("is PIN-gated, validated, and recorded as an antenna_map command row", async () => {
    const { service, store, settings } = await station();
    const current = await service.rfidSettings();
    await expect(service.saveRfidSettings(current, "")).rejects.toBeInstanceOf(AdminRefusedError);
    await expect(service.saveRfidSettings({ ...current, antennaMap: { 1: "Battery zone" } }, PIN)).rejects.toThrow(/not a location code/);
    await expect(service.saveRfidSettings({ ...current, tuning: { ...current.tuning, hysteresisWindows: 0 } }, PIN)).rejects.toThrow(/hysteresisWindows/);
    await service.saveRfidSettings({ antennaMap: { 1: "loc-rfid-desk", 2: "LOC-ZONE-B" }, tuning: { ...current.tuning, w1: 0.2 } }, PIN);
    expect((await settings.load()).antennaMap).toEqual({ 1: "LOC-RFID-DESK", 2: "LOC-ZONE-B" });
    expect((await store.getEvents()).at(-1)).toMatchObject({ event_type: "command", command_context: "antenna_map", value: "1=LOC-RFID-DESK; 2=LOC-ZONE-B" });
  });
});

describe("live reader input", () => {
  class FakeReader implements ReaderChannel {
    queue: ReaderInput[] = [];
    acked = 0;
    async status(): Promise<ReaderStatus> { throw new Error("not used"); }
    outbox = "outbox-1";
    async take() { return { outbox: this.outbox, inputs: this.queue.filter((i) => i.id > this.acked) }; }
    async ack(id: number) { this.acked = id; }
    async configure(): Promise<ReaderStatus> { throw new Error("not used"); }
    async pushKey() { return "k"; }
  }

  it("writes observations and runs handheld scans through the grammar, then acknowledges", async () => {
    const reader = new FakeReader();
    const { service, store } = await station({ reader });
    reader.queue.push(
      { id: 1, kind: "observation", fields: { event_type: "observation", value: "A02A061028A202123A020401", location_context: "LOC-ZONE-A", reader_id: "impinj-r700-lab01", antenna_id: "1", notes: "appeared" } },
      { id: 2, kind: "scan", value: "LOC-BACK-A1", handheld: { reader_id: "unitech-rp902-01" } },
      { id: 3, kind: "scan", value: "E28011700000020F1AD9C0A1", handheld: { reader_id: "unitech-rp902-01", read_count: 3 } },
      { id: 4, kind: "scan", value: "E28011700000020F1AD9C0A1", handheld: { avg_rssi_dbm: 9 } },
    );
    const r = await service.takeReaderInput();
    expect(r).toMatchObject({ observations: 1, scans: 2 });
    expect(r.refused[0]).toMatch(/RSSI/);
    expect(reader.acked).toBe(4);
    const rows = await store.getEvents();
    expect(rows.map((e) => [e.event_type, e.command_context])).toEqual([["observation", ""], ["location", ""], ["epc", "place"]]);
    expect(rows[2]).toMatchObject({ reader_id: "unitech-rp902-01", read_count: "3", user: "maria" });
    expect((await service.takeReaderInput()).observations).toBe(0);
    await expectCanonical(store);
  });

  it("takes nothing until someone has picked their name", async () => {
    const reader = new FakeReader();
    const { service } = await station({ reader });
    service.setUser("");
    reader.queue.push({ id: 1, kind: "scan", value: "LOC-BACK-A1", handheld: {} });
    expect(await service.takeReaderInput()).toMatchObject({ observations: 0, scans: 0 });
    expect(reader.acked).toBe(0);
  });
});

describe("review findings 3, 7, 8 and 11", () => {
  /** An outbox that delivers at least once: its ack can fail, as a crash between write and ack would. */
  class FlakyReader implements ReaderChannel {
    queue: ReaderInput[] = [];
    acked = 0;
    failAcks = 0;
    async status(): Promise<ReaderStatus> { throw new Error("not used"); }
    outbox = "outbox-1";
    async take() { return { outbox: this.outbox, inputs: this.queue.filter((i) => i.id > this.acked) }; }
    async ack(id: number) {
      if (this.failAcks > 0) { this.failAcks--; throw new Error("crashed before the acknowledgement"); }
      this.acked = id;
    }
    async configure(): Promise<ReaderStatus> { throw new Error("not used"); }
    async pushKey() { return "k"; }
  }
  const obs = (id: number, notes = "appeared"): ReaderInput => ({
    id, kind: "observation",
    fields: { event_type: "observation", value: "A02A061028A202123A020401", location_context: "LOC-ZONE-A", reader_id: "r", antenna_id: "1", notes, datetime_utc: "2026-12-06T08:59:00Z" },
  });

  it("8: a crash between writing the rows and the acknowledgement writes nothing twice", async () => {
    const reader = new FlakyReader();
    const { service, store } = await station({ reader });
    reader.queue.push(obs(1), { id: 2, kind: "scan", value: "E28011700000020F1AD9C0A1", handheld: { reader_id: "rp902" } }, obs(3, "moved"));
    reader.failAcks = 1;
    await expect(service.takeReaderInput()).rejects.toThrow(/crashed/);
    expect(await store.getEvents()).toHaveLength(3);
    await service.takeReaderInput();                  // the same three are offered again
    expect(await store.getEvents()).toHaveLength(3);
    expect(reader.acked).toBe(3);
  });

  it("8: two takes at once (a user switch) run as one", async () => {
    const reader = new FlakyReader();
    const { service, store } = await station({ reader });
    reader.queue.push(obs(1), obs(2, "moved"));
    await Promise.all([service.takeReaderInput(), service.takeReaderInput()]);
    expect(await store.getEvents()).toHaveLength(2);
  });

  it("7: an observation is stamped with its window's end, so an old import never outranks a newer scan", async () => {
    const { service, store } = await station();
    await service.addItem({ description: "Scope", epc: "E28011700000020F1AD9C0A1" });
    await service.scan("LOC-BACK-A1");
    await service.scan("E28011700000020F1AD9C0A1");    // placed at 09:00 today
    const lines = ["Timestamp,EPC,TID,Antenna,RSSI"];
    for (let s = 0; s < 6; s++) lines.push(`2026-12-01T10:00:0${s}Z,E28011700000020F1AD9C0A1,,3,-45`);
    await service.importRfidBatch(lines.join("\n"), {});
    const obsRow = (await store.getEvents()).find((e) => e.event_type === "observation")!;
    expect(obsRow.datetime_utc).toBe(obsRow.window_end_utc);
    expect(obsRow.datetime_utc < "2026-12-06").toBe(true);
    const row = (await service.getStatus()).rows[0];
    expect(row.status).toBe("on-shelf-LOC-BACK-A1");
    expect(row.confidence).toBe("disputed");        // the reader disagrees; the newer place is what is shown
  });

  it("3: committing a count twice at once writes its missing rows once", async () => {
    const { service, store } = await station();
    await service.addItem({ description: "A", serial_number: "T-0001" });
    await service.addItem({ description: "B", serial_number: "T-0002" });
    for (const c of ["LOC-BACK-A1", "T-0001", "LOC-BACK-A1", "T-0002", "LOC-BACK-A1", "CMD-CYCLE-COUNT", "T-0001"]) await service.scan(c);
    const results = await Promise.allSettled([service.commitCount(), service.commitCount()]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await store.getEvents()).filter((e) => e.command_context === "missing")).toHaveLength(1);
    expect((await store.getEvents()).filter((e) => e.command_context === "done")).toHaveLength(1);
  });

  it("11: a handheld's scans arm and count in their own station, never the keyboard's", async () => {
    const reader = new FlakyReader();
    const { service, store } = await station({ reader });
    await service.addItem({ description: "Scope", epc: "E28011700000020F1AD9C0A1" });
    await service.scan("LOC-BACK-A1");                // armed at the bench
    reader.queue.push({ id: 1, kind: "scan", value: "E28011700000020F1AD9C0A1", handheld: { reader_id: "rp902-across-the-room" } });
    await service.takeReaderInput();
    expect((await store.getEvents()).at(-1)).toMatchObject({ event_type: "epc", command_context: "", location_context: "" });
    expect(service.getArmed()?.location).toBe("LOC-BACK-A1");
  });
});

describe("review finding 11: an unlocked session reaches the process that re-checks the PIN", () => {
  it("passes the main process's session token, not an empty PIN, once unlocked", async () => {
    const seen: string[] = [];
    const reader: ReaderChannel = {
      status: async () => { throw new Error("not used"); },
      take: async () => ({ outbox: "o", inputs: [] }), ack: async () => undefined,
      configure: async (_c, credential) => { seen.push(credential); throw new Error("stop here"); },
      pushKey: async (credential) => { seen.push(credential); return "key"; },
    };
    const opened: string[] = [];
    const svc = new LedgerService({
      store: new MemoryLedgerStore({ deviceId: "INV-T" }), reader,
      config: { ...DEFAULT_CONFIG, adminPinSha256: await sha256(PIN) },
      adminSessions: { open: async (pin) => { opened.push(pin); return "adm_token"; }, refresh: async () => true, close: async () => undefined },
    });
    svc.setUser("maria");
    expect(await svc.unlockAdmin(PIN)).toBe(true);
    expect(opened).toEqual([PIN]);
    expect(await svc.readerPushKey("")).toBe("key");
    await expect(svc.configureReader({ pushEnabled: true }, "")).rejects.toThrow(/stop here/);
    expect(seen).toEqual(["adm_token", "adm_token"]);
    svc.lockAdmin();
    await expect(svc.readerPushKey("")).rejects.toBeInstanceOf(AdminRefusedError);
  });
});

describe("second review: handheld counts, transient failures, sessions, shared identifiers", () => {
  class Outbox implements ReaderChannel {
    queue: ReaderInput[] = [];
    acked = 0;
    async status(): Promise<ReaderStatus> { throw new Error("not used"); }
    async take() { return { outbox: "o1", inputs: this.queue.filter((i) => i.id > this.acked) }; }
    async ack(id: number) { this.acked = id; }
    async configure(): Promise<ReaderStatus> { throw new Error("not used"); }
    async pushKey() { return "k"; }
  }
  const pull = (id: number, value: string, reader = "rp902-a"): ReaderInput => ({ id, kind: "scan", value, handheld: { reader_id: reader } });

  it("1: a handheld count runs to the end: CMD-DONE writes missing and done with its delivery, and the count closes", async () => {
    const reader = new Outbox();
    const { service, store } = await station({ reader });
    await service.addItem({ description: "A", serial_number: "T-0001" });
    await service.addItem({ description: "B", serial_number: "T-0002" });
    for (const c of ["LOC-BACK-A1", "T-0001", "LOC-BACK-A1", "T-0002"]) await service.scan(c);
    reader.queue.push(pull(1, "LOC-BACK-A1"), pull(2, "CMD-CYCLE-COUNT"), pull(3, "T-0001"), pull(4, "CMD-DONE"), pull(5, "T-0001"));
    await service.takeReaderInput();
    const rows = await store.getEvents();
    expect(rows.filter((e) => e.command_context === "missing").map((e) => e.value)).toHaveLength(1);
    expect(rows.filter((e) => e.command_context === "done")).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ value: "T-0001", command_context: "" });   // after CMD-DONE: not a count
    expect(service.openCounts()).toEqual([]);
    expect(await store.delivered("reader-outbox:o1")).toBe(5);
  });

  it("1: an open handheld count is listed, can be recorded from the station, and ends unwritten after its idle time", async () => {
    const reader = new Outbox();
    const { service, store, advance } = await station({ reader });
    await service.addItem({ description: "A", serial_number: "T-0001" });
    reader.queue.push(pull(1, "LOC-BACK-A1", "rp902-b"), pull(2, "CMD-CYCLE-COUNT", "rp902-b"));
    await service.takeReaderInput();
    expect(service.openCounts()).toMatchObject([{ station: "rp902-b", place: "LOC-BACK-A1", seen: 0 }]);
    await service.commitCount("rp902-b");
    expect((await store.getEvents()).filter((e) => e.command_context === "done")).toHaveLength(1);

    reader.queue.push(pull(3, "LOC-BACK-A1", "rp902-b"), pull(4, "CMD-CYCLE-COUNT", "rp902-b"));
    await service.takeReaderInput();
    expect(service.openCounts()).toHaveLength(1);
    advance(31 * 60);
    expect(service.openCounts()).toEqual([]);
    reader.queue.push(pull(5, "T-0001", "rp902-b"));
    await service.takeReaderInput();
    expect((await store.getEvents()).at(-1)?.command_context).toBe("");
  });

  it("3: a store failure is not a refusal: nothing is acknowledged, and the scan is written on the next take", async () => {
    const reader = new Outbox();
    const { service, store } = await station({ reader });
    const real = store.appendEvent.bind(store);
    let fail = 1;
    store.appendEvent = async (...args) => {
      if (fail-- > 0) { const e = new Error("quota exceeded"); e.name = "QuotaExceededError"; throw e; }
      return real(...args);
    };
    reader.queue.push(pull(1, "E28011700000020F1AD9C0A1"));
    await expect(service.takeReaderInput()).rejects.toThrow(/quota exceeded/);
    expect(reader.acked).toBe(0);
    expect(await store.delivered("reader-outbox:o1")).toBe(0);
    expect(await store.getEvents()).toEqual([]);
    await service.takeReaderInput();
    expect(await store.getEvents()).toHaveLength(1);
    expect(reader.acked).toBe(1);
  });

  it("8: a duplicated outbox id is written once, and ids that go backwards are skipped", async () => {
    const reader = new Outbox();
    const { service, store } = await station({ reader });
    reader.queue.push(pull(1, "LOC-BACK-A1"), pull(2, "E28011700000020F1AD9C0A1"), pull(2, "E28011700000020F1AD9C0A1"));
    await service.takeReaderInput();
    expect(await store.getEvents()).toHaveLength(2);
  });

  it("8: a new outbox (the file lost and minted again) is its own delivery channel", async () => {
    const reader = new Outbox();
    const { service, store } = await station({ reader });
    reader.queue.push(pull(1, "LOC-BACK-A1"));
    await service.takeReaderInput();
    const fresh = new Outbox();
    const svc2 = new LedgerService({ store, reader: fresh, config: DEFAULT_CONFIG });
    svc2.setUser("maria");
    fresh.take = async () => ({ outbox: "o2", inputs: [pull(1, "LOC-BACK-B2")] });
    await svc2.takeReaderInput();
    expect((await store.getEvents()).map((e) => e.value)).toEqual(["LOC-BACK-A1", "LOC-BACK-B2"]);
  });

  it("7: when the main process's session has ended, the page locks and asks for the PIN", async () => {
    let alive = true;
    const svc = new LedgerService({
      store: new MemoryLedgerStore({ deviceId: "INV-T" }),
      config: { ...DEFAULT_CONFIG, adminPinSha256: await sha256(PIN) },
      adminSessions: { open: async () => "adm_token", refresh: async () => alive, close: async () => undefined },
    });
    svc.setUser("maria");
    const a = await svc.addItem({ description: "Scope" });
    await svc.unlockAdmin(PIN);
    await svc.reviseItem(a.item_id, { description: "Scope 2" });
    alive = false;
    await expect(svc.reviseItem(a.item_id, { description: "Scope 3" })).rejects.toThrow(/session has ended/);
    expect(svc.isAdminUnlocked()).toBe(false);
  });

  it("4: an item that shares an identifier in legacy data can still be revised, and restoring onto a live holder is refused", async () => {
    const { service, store } = await station();
    const EPC = "E28011700000020F1AD9C0C3";
    const row = (event_id: string, item_id: string, action: string, description: string, t: string) =>
      ({ event_id, item_id, action, description, category: "", gtin: "", serial_number: "", epc: EPC, user: "x", datetime_utc: t });
    await store.importRows({ items: [
      row("INV-A-I-000001", "ITM-A-0001", "add", "Scope", "2026-12-01T00:00:00Z"),
      row("INV-B-I-000001", "ITM-B-0001", "add", "Probe", "2026-12-01T00:00:01Z"),
      row("INV-C-I-000001", "ITM-C-0001", "add", "Old meter", "2026-11-01T00:00:00Z"),
      row("INV-C-I-000002", "ITM-C-0001", "retire", "Old meter", "2026-11-02T00:00:00Z"),
    ] });
    await service.reviseItem("ITM-A-0001", { description: "Scope, 4 channel" }, { pin: PIN });
    expect((await service.getStatus()).conflicts.map((c) => c.kind)).toContain("identifier-clash");
    await expect(service.restoreItem("ITM-C-0001", "found it", { pin: PIN })).rejects.toThrow(/now carried by ITM-A-0001/);
  });

  it("8: a scan does not rebuild the registry while the item master is unchanged", async () => {
    const { service, store } = await station();
    const items = Array.from({ length: 30_000 }, (_, i) => ({
      event_id: `INV-X-I-${String(i + 1).padStart(6, "0")}`, item_id: `ITM-X-${String(i + 1).padStart(5, "0")}`, action: "add",
      description: `Item ${i}`, category: "", gtin: "", serial_number: `T-${String(i).padStart(5, "0")}`, epc: "", user: "x", datetime_utc: "2026-12-01T00:00:00Z",
    }));
    await store.importRows({ items });
    await service.scan("T-00001");                    // the first scan builds it
    const started = performance.now();
    for (let i = 0; i < 40; i++) await service.scan(`T-${String(i).padStart(5, "0")}`);
    expect(performance.now() - started).toBeLessThan(REGISTRY_SCANS_BUDGET_MS);
  });
});

/** 40 scans over a 30k-item master once the registry is built (rebuilding it each time took several seconds). */
const REGISTRY_SCANS_BUDGET_MS = 1500;
