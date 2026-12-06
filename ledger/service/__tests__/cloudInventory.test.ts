/**
 * A fresh phone meets the cloud's inventory: it connects, pulls the cloud
 * app's rows and its location catalog, and from then on the cloud's printed
 * shelf labels (LOC:A1) scan as places, offline too. The rows are the ones the
 * backend publishes (fixtures/cloud/relay_rows.json, see
 * core/__tests__/cloudBridge.test.ts); the relay here serves them with the
 * real relay's response shapes.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { LedgerService } from "../ledgerService.ts";
import { CloudSync, type KeyValueStore } from "../cloudSync.ts";
import { DEFAULT_CONFIG } from "../types.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";
import { explainScan } from "../scanGuide.ts";

const golden = JSON.parse(readFileSync(new URL("../../fixtures/cloud/relay_rows.json", import.meta.url), "utf8")) as {
  rows: { kind: string; device_id: string; event_id: string; row: Record<string, string> }[];
  catalog: { locations: Record<string, string>; aliases: Record<string, string> };
};

const clock = { ms: 0 };
const iso = () => new Date(clock.ms).toISOString().replace(/\.\d{3}Z$/, "Z");

class CloudRelay {
  rows = golden.rows.map((r, i) => ({ ...r, cursor: i + 1 }));
  catalogRoute = true;
  fetch = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(String(url), "http://relay");
    const path = u.pathname.replace(/^\/api\/v1/, "");
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (path === "/auth/login") return json(200, { access_token: "jwt" });
    if (path === "/ledger/devices" && init.method === "POST") {
      return json(201, { device_id: body.device_id, label: body.label, token: "ldt_phone" });
    }
    if (path === "/ledger/devices") return json(200, { devices: [] });
    if (path === "/ledger/rows" && init.method === "POST") {
      let accepted = 0;
      for (const [key, kind] of [["items", "items"], ["events", "log"]] as const) {
        for (const r of (body[key] ?? []) as Record<string, string>[]) {
          this.rows.push({ kind, device_id: "INVPHONE01", event_id: r.event_id, row: r, cursor: this.rows.length + 1 });
          accepted++;
        }
      }
      return json(200, { accepted, duplicates: 0, collisions: [] });
    }
    if (path === "/ledger/rows") {
      const since = Number(u.searchParams.get("since") ?? 0);
      const page = this.rows.filter((r) => r.cursor > since);
      return json(200, { rows: page, next_cursor: page.length ? page[page.length - 1].cursor : since, has_more: false });
    }
    if (path === "/ledger/locations" && this.catalogRoute) return json(200, golden.catalog);
    return json(404, { detail: "Not Found" });
  };
}

function storage(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

function phone(relay: CloudRelay, kv = storage()) {
  const store = new MemoryLedgerStore({ deviceId: "INVPHONE01", now: iso });
  const cloud = new CloudSync({
    baseUrl: "/api/v1", deviceId: "INVPHONE01", fetchImpl: relay.fetch as typeof fetch,
    storage: kv, now: () => clock.ms, online: () => true,
  });
  const service = new LedgerService({ store, cloud, now: () => clock.ms, config: DEFAULT_CONFIG });
  service.setUser("maria");
  return { service, store, kv };
}

beforeEach(() => { clock.ms = Date.UTC(2026, 11, 6, 10, 0, 0); });

describe("a fresh phone and the cloud's inventory", () => {
  it("is empty until it connects, then shows every item where the cloud put it", async () => {
    const relay = new CloudRelay();
    const { service } = phone(relay);
    expect((await service.getStatus()).rows).toEqual([]);
    await service.connectCloud("maria", "pw", "Maria's phone");
    const report = await service.syncCloud();
    expect(report.ok).toBe(true);
    expect(report.imported).toEqual({ items: 9, events: 25 });
    const rows = (await service.getStatus()).rows;
    expect(rows).toHaveLength(9);
    expect(rows.find((r) => r.description === "Walkie talkie")?.status_label)
      .toBe("on Shelf F1 (Woolf Hall SEAR Lab)");
  });

  it("shows the cloud's counts per shelf, follows a later stock-out, and says which way rows went", async () => {
    const relay = new CloudRelay();
    const { service } = phone(relay);
    await service.connectCloud("maria", "pw", "Maria's phone");
    await service.syncCloud();
    let status = await service.getStatus();
    const walkie = status.rows.find((r) => r.description === "Walkie talkie")!;
    expect(status.stock[walkie.item_id].onHand).toEqual([{ location: "LOC-F1", quantity: "3" }]);
    expect(service.cloudStatus()).toMatchObject({ lastReceivedRows: 34, lastSentUtc: null });

    // Someone stocks one out in the cloud app: the cloud publishes the event and the new balance.
    clock.ms += 60_000;
    const cloud = "INV-C10UD0";
    const base = { reader_id: "", antenna_id: "", avg_rssi_dbm: "", read_count: "", window_start_utc: "",
                   window_end_utc: "", confidence: "", user: "cloud-app", datetime_utc: iso() };
    relay.rows.push({ kind: "log", device_id: cloud, event_id: `${cloud}-000901`, cursor: relay.rows.length + 1, row: {
      ...base, event_id: `${cloud}-000901`, device_id: cloud, seq: "901", event_type: "command", value: walkie.item_id,
      location_context: "", command_context: "stock", notes: "on_hand=LOC-F1:2; total=2; unit=pcs",
    } });
    await service.scan("LOC-A1");
    await service.syncCloud();
    status = await service.getStatus();
    expect(status.stock[walkie.item_id].onHand).toEqual([{ location: "LOC-F1", quantity: "2" }]);
    expect(service.cloudStatus()).toMatchObject({ lastReceivedRows: 1, lastSentRows: 1 });
    expect(service.cloudStatus()?.lastSentUtc).toBe(iso());
  });

  it("scans the cloud's printed LOC:A1 label as the place LOC-A1, and its catalog survives a restart offline", async () => {
    const relay = new CloudRelay();
    const kv = storage();
    const first = phone(relay, kv);
    expect(first.service.classify("LOC:A1").kind).toBe("unrecognised");       // before the catalog
    await first.service.connectCloud("maria", "pw", "Maria's phone");
    await first.service.syncCloud();
    expect(first.service.classify("LOC:A1")).toEqual({ kind: "location", value: "LOC-A1" });
    expect(first.service.classify("loc-a1")).toEqual({ kind: "location", value: "LOC-A1" });
    expect(first.service.config.locations["LOC-BACK-A1"]).toBe("Back shelves A-1");   // printed places kept
    expect(DEFAULT_CONFIG.locations["LOC-A1"]).toBeUndefined();                       // the default untouched

    // A restart with no network: the kept catalog still names the place.
    const again = phone(relay, kv);
    expect(again.service.classify("LOC:A1")).toEqual({ kind: "location", value: "LOC-A1" });
    expect(again.service.labelFor("LOC-A1")).toBe("Shelf A1 (Woolf Hall SEAR Lab)");
  });

  it("Test a scan recognises the cloud's places, in either printed form, once they are pulled", async () => {
    const relay = new CloudRelay();
    const { service } = phone(relay);
    expect(await explainScan(service, "LOC-A1")).toMatchObject({ recognised: false });
    expect(await explainScan(service, "LOC:A1")).toMatchObject({ kind: "location", recognised: false });
    await service.connectCloud("maria", "pw", "Maria's phone");
    await service.syncCloud();
    for (const raw of ["LOC-A1", "LOC:A1", "loc:a1"]) {
      expect(await explainScan(service, raw), raw).toMatchObject({
        kind: "location", value: "LOC-A1", recognised: true,
        title: "Shelf or place: Shelf A1 (Woolf Hall SEAR Lab)",
      });
    }
    // Explaining records nothing.
    expect((await service.getEvents()).filter((e) => e.device_id === "INVPHONE01")).toEqual([]);
  });

  it("places a cloud item by its label and pushes the scan for the cloud to see", async () => {
    const relay = new CloudRelay();
    const { service } = phone(relay);
    await service.connectCloud("maria", "pw", "Maria's phone");
    await service.syncCloud();
    expect((await service.scan("LOC:A1")).result).toBe("armed");
    const out = await service.scan("E280111222233344440028");            // the thermometer's label
    expect(out.result === "logged" && out.item?.description).toBe("Infrared body thermometer");
    const status = await service.getStatus();
    expect(status.rows.find((r) => r.description === "Infrared body thermometer")?.status).toBe("on-shelf-LOC-A1");
    const pushed = await service.syncCloud();
    expect(pushed.pushed.events).toBe(2);
    const sent = relay.rows.filter((r) => r.device_id === "INVPHONE01").map((r) => r.row);
    expect(sent.map((r) => [r.event_type, r.value, r.location_context])).toEqual([
      ["location", "LOC-A1", ""],
      ["gtin", "E280111222233344440028", "LOC-A1"],
    ]);
  });

  it("queues a phone placement that contradicts a cloud move inside the window", async () => {
    const relay = new CloudRelay();
    const { service } = phone(relay);
    await service.connectCloud("maria", "pw", "Maria's phone");
    await service.syncCloud();
    // The cloud recorded the walkie-talkie leaving F1 (3 remain) at 16:06:00.
    const cloudMove = golden.rows.find((r) => r.row.notes?.startsWith("cloud STOCK_OUT qty=1 from LOC-F1"))!.row;
    clock.ms = Date.parse(cloudMove.datetime_utc) + 4000;
    await service.scan("LOC:A1");
    await service.scan("E280111222233344440031");
    const status = await service.getStatus();
    const walkie = status.rows.find((r) => r.description === "Walkie talkie")!;
    expect(walkie.status).toBe("conflict");
    expect(status.conflicts.map((c) => c.event_ids.includes(cloudMove.event_id))).toEqual([true]);
  });

  it("keeps working against a cloud that has no catalog route yet", async () => {
    const relay = new CloudRelay();
    relay.catalogRoute = false;
    const { service } = phone(relay);
    await service.connectCloud("maria", "pw", "Maria's phone");
    const report = await service.syncCloud();
    expect(report.ok).toBe(true);
    expect(service.cloudStatus()?.catalog ?? null).toBeNull();
    expect(service.classify("LOC:A1").kind).toBe("unrecognised");
  });

  it("mints its own items as ITM-<install>-NNNN, the cloud's shape, without colliding with the cloud's", async () => {
    const relay = new CloudRelay();
    const { service } = phone(relay);
    await service.connectCloud("maria", "pw", "Maria's phone");
    await service.syncCloud();
    const mine = await service.addItem({ description: "Bench multimeter" });
    expect(mine.item_id).toBe("ITM-INVPHONE01-0001");
    expect((await service.getStatus()).conflicts).toEqual([]);
  });
});
