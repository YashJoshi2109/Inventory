/**
 * The main process's cloud wiring (src/cloud.ts), without Electron.
 *
 * A desktop here is what main.ts builds: a ConfigFile on a temp config.ini, a
 * FolderInstall on a temp data/, and a CloudController with a fake relay as
 * its fetch. Its page is the ledger's own DesktopCloud + LedgerService over an
 * IPC stand-in (structuredClone). A phone is the ledger's CloudSync, as the
 * phone build runs it. The relay is an in-memory twin of the backend's rules;
 * desktop/e2e/cloud.spec.ts runs the same story against the real backend.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CloudController, DEFAULT_CLOUD_BASE_URL, configTokenStore, resolveCloudBase,
} from "../cloud.ts";
import { ConfigFile, parseIni } from "../config.ts";
import { FolderInstall } from "../../../ledger/node/folderSync.ts";
import { DesktopCloud, DesktopMirror, type DesktopApi } from "../../../ledger/bridge/desktop.ts";
import { CloudSync } from "../../../ledger/service/cloudSync.ts";
import { LedgerService } from "../../../ledger/service/ledgerService.ts";
import { DEFAULT_CONFIG } from "../../../ledger/service/types.ts";
import { MemoryLedgerStore } from "../../../ledger/store/memory.ts";

const BASE = "https://cloud.example.edu/api/v1";
const GTIN = "00614141123452";
const clock = { ms: Date.UTC(2026, 11, 5, 9, 0, 0) };
const iso = () => new Date(clock.ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const tick = (s = 1) => { clock.ms += s * 1000; };

interface Held { id: number; kind: string; device_id: string; event_id: string; json: string }

/** The relay's rules, in memory: own rows only, insert-only, cursor paging, revocable tokens. */
class FakeRelay {
  rows: Held[] = [];
  devices = new Map<string, { token: string; revoked: boolean }>();
  calls: string[] = [];
  down = false;

  fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.calls.push(`${init.method ?? "GET"} ${url.href}`);
    if (this.down) throw new TypeError("fetch failed");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const auth = String((init.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", "");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const json = (status: number, b: unknown) => new Response(status === 204 ? null : JSON.stringify(b), { status });
    const device = [...this.devices].find(([, d]) => d.token === auth && !d.revoked)?.[0];

    if (path === "/auth/login" && init.method === "POST") {
      return body.password === "pw" ? json(200, { access_token: `jwt:${body.username}` }) : json(401, { detail: "Incorrect username or password" });
    }
    if (path === "/ledger/devices" && init.method === "POST") {
      if (!auth.startsWith("jwt:")) return json(401, { detail: "Not authenticated" });
      const token = `ldt_${body.device_id}_${Math.random().toString(36).slice(2)}`;
      this.devices.set(body.device_id, { token, revoked: false });
      return json(201, { device_id: body.device_id, label: body.label, token });
    }
    if (!device) return json(401, { detail: "Unknown or revoked device token" });
    if (path.startsWith("/ledger/devices/") && init.method === "DELETE") {
      const id = decodeURIComponent(path.slice("/ledger/devices/".length));
      if (id !== device) return json(403, { detail: "a device token may revoke only its own device" });
      this.devices.get(id)!.revoked = true;
      return json(204, null);
    }
    if (path === "/ledger/devices") {
      const files: Record<string, Record<string, { rows: number; last_seq: number }>> = {};
      for (const r of this.rows) {
        const f = (files[r.device_id] ??= {});
        const s = (f[r.kind] ??= { rows: 0, last_seq: 0 });
        s.rows++;
        s.last_seq = Math.max(s.last_seq, Number(/(\d+)$/.exec(r.event_id)![1]));
      }
      return json(200, { devices: [...this.devices.keys()].map((d) => ({ device_id: d, files: files[d] ?? {} })) });
    }
    if (path === "/ledger/rows" && init.method === "POST") {
      let accepted = 0, duplicates = 0;
      for (const [key, kind] of [["items", "items"], ["events", "log"]] as const) {
        for (const r of (body[key] ?? []) as Record<string, string>[]) {
          const canon = JSON.stringify(r, Object.keys(r).sort());
          if (this.rows.some((h) => h.event_id === r.event_id)) { duplicates++; continue; }
          this.rows.push({ id: this.rows.length + 1, kind, device_id: device, event_id: r.event_id, json: canon });
          accepted++;
        }
      }
      return json(200, { accepted, duplicates, collisions: [] });
    }
    if (path === "/ledger/rows") {
      const since = Number(url.searchParams.get("since") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 500);
      const found = this.rows.filter((r) => r.id > since).slice(0, limit + 1);
      const page = found.slice(0, limit);
      return json(200, {
        rows: page.map((r) => ({ cursor: r.id, kind: r.kind, device_id: r.device_id, event_id: r.event_id, row: JSON.parse(r.json) })),
        next_cursor: page.length ? page[page.length - 1].id : since,
        has_more: found.length > limit,
      });
    }
    return json(404, { detail: "not found" });
  }) as typeof fetch;
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "desktop-cloud-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const noPin = { verify: async () => ({ ok: false as const, reason: "unset" as const, message: "no PIN" }) };

/** What main.ts builds, plus the page's half over a structuredClone IPC. */
async function desktop(relay: FakeRelay, opts: { baseUrl?: string; online?: () => boolean } = {}) {
  const dir = join(root, `desktop-${Math.random().toString(36).slice(2, 8)}`);
  const config = new ConfigFile(join(dir, "config.ini"));
  if (opts.baseUrl !== undefined) config.setIn("cloud", { base_url: opts.baseUrl });
  const id = config.get("device_id");
  const install = new FolderInstall({ dataDir: join(dir, "data"), deviceId: id, pin: noPin as never, nowUtc: iso });
  const controller = new CloudController({
    settings: { get: (k) => config.getIn("cloud", k), set: (e) => config.setIn("cloud", e) },
    deviceId: id, install, fetchImpl: relay.fetch, isOnline: opts.online ?? (() => true),
    now: () => clock.ms, intervalMs: 45_000,
  });
  const ipc = async <T>(v: T | Promise<T>): Promise<T> => structuredClone(await v);
  const api = {
    transport: "electron",
    readAll: () => ipc(install.readAll()),
    write: (rows: never) => ipc(install.write(rows)),
    readShared: () => ipc(install.readShared()),
    cloudStatus: () => ipc(controller.status()),
    cloudConnect: (u: string, p: string, l: string) => ipc(controller.connect(u, p, l)),
    cloudDisconnect: () => ipc(controller.disconnect()),
    cloudSync: () => ipc(controller.syncNow()),
  } as unknown as DesktopApi;
  const service = new LedgerService({
    store: new MemoryLedgerStore({ deviceId: id, now: () => { const t = iso(); tick(); return t; } }),
    config: { ...DEFAULT_CONFIG, ambiguitySeconds: 10 },
    mirror: new DesktopMirror(api),
    cloud: new DesktopCloud(api, await api.cloudStatus()),
    now: () => clock.ms,
  });
  service.setUser("yash");
  await service.bootstrap();
  return { dir, config, id, install, controller, service, configText: () => readFileSync(join(dir, "config.ini"), "utf8") };
}

function phone(relay: FakeRelay, id = "INVPHONE00001") {
  const cloud = new CloudSync({ baseUrl: BASE, deviceId: id, fetchImpl: relay.fetch, now: () => clock.ms, online: () => true });
  const service = new LedgerService({
    store: new MemoryLedgerStore({ deviceId: id, now: () => { const t = iso(); tick(); return t; } }),
    config: { ...DEFAULT_CONFIG, ambiguitySeconds: 10 }, cloud, now: () => clock.ms,
  });
  service.setUser("pat");
  return { service };
}

describe("resolveCloudBase", () => {
  it("defaults to the lab's cloud app and accepts https", () => {
    expect(resolveCloudBase("")).toEqual({ baseUrl: DEFAULT_CLOUD_BASE_URL, origin: "https://inventory-brown-beta.vercel.app" });
    expect(resolveCloudBase("https://x.example/api/v1/")).toEqual({ baseUrl: "https://x.example/api/v1", origin: "https://x.example" });
  });
  it("allows plain http only to this computer", () => {
    expect(resolveCloudBase("http://127.0.0.1:8765/api/v1")).toMatchObject({ origin: "http://127.0.0.1:8765" });
    expect(resolveCloudBase("http://localhost:8765/api/v1")).toMatchObject({ origin: "http://localhost:8765" });
    expect(resolveCloudBase("http://cloud.example.edu/api/v1")).toHaveProperty("error");
  });
  it("refuses credentials, queries, other schemes and junk", () => {
    for (const bad of ["https://u:p@x.example/api", "https://x.example/api?k=1", "ftp://x.example/", "not a url"]) {
      expect(resolveCloudBase(bad), bad).toHaveProperty("error");
    }
  });
});

describe("configTokenStore", () => {
  it("keeps the token in config.ini's [cloud] section, one line, nothing host.py would choke on", () => {
    const config = new ConfigFile(join(root, "config.ini"));
    const store = configTokenStore({ get: (k) => config.getIn("cloud", k), set: (e) => config.setIn("cloud", e) });
    store.setItem("raid_ledger_cloud:X", JSON.stringify({ token: "ldt_abc", label: "Lab PC", cursor: 7, lastError: "100% broken\nsecond line" }));
    const ini = parseIni(readFileSync(join(root, "config.ini"), "utf8"));
    expect(ini.get("cloud")?.get("device_token")).toBe("ldt_abc");
    expect(ini.get("cloud")?.get("last_error")).toBe("100  broken second line");
    expect(ini.get("app")?.get("device_id")).toMatch(/^INV[0-9A-F]{10}$/);
    expect(JSON.parse(store.getItem("raid_ledger_cloud:X")!)).toMatchObject({ token: "ldt_abc", label: "Lab PC", cursor: 7 });
  });
});

describe("CloudController", () => {
  it("is off by default: no request, nothing written to config.ini", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    const before = d.configText();
    await d.service.scan(GTIN);
    d.controller.tick();
    d.controller.nudge();
    const r = await d.controller.syncNow();
    expect(r.ok).toBe(false);
    expect(relay.calls).toEqual([]);
    expect(d.controller.sent).toEqual([]);
    expect(d.controller.status()).toMatchObject({ connected: false, host: "desktop", requests: 0 });
    expect(d.configText()).toBe(before.replace(/\n$/, "\n"));
    expect(d.configText()).not.toContain("device_token");
  });

  it("an offline scan reaches a phone once cloud sync is on; the password is never kept and the token never reaches the page", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    await d.service.addItem({ description: "NMC 21700 Cell", gtin: GTIN });
    await d.service.scan("LOC-BACK-A1");
    await d.service.scan(GTIN);
    expect(relay.calls).toEqual([]);

    const status = await d.service.connectCloud("ana", "pw", "Bench PC");
    expect(status.connected).toBe(true);
    const r = await d.service.syncCloud();
    expect(r.ok, r.error).toBe(true);
    expect(r.pushed.events).toBe(2);

    const token = d.config.getIn("cloud", "device_token");
    expect(token).toMatch(/^ldt_/);
    expect(d.configText()).not.toContain("pw\n");
    expect(JSON.stringify(d.service.cloudStatus())).not.toContain(token);
    expect(JSON.stringify(await d.controller.status())).not.toContain(token);

    const p = phone(relay);
    await p.service.connectCloud("ana", "pw", "Phone");
    expect((await p.service.syncCloud()).ok).toBe(true);
    const rows = (await p.service.getStatus()).rows;
    expect(rows[0].status).toBe("on-shelf-LOC-BACK-A1");
  });

  it("pulls a phone's rows into data/synced/cloud/ and the page takes them in without a request of its own", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    await d.service.connectCloud("ana", "pw", "Bench PC");
    const p = phone(relay);
    await p.service.connectCloud("ana", "pw", "Phone");
    await p.service.scan("LOC-RFID-DESK");
    await p.service.syncCloud();

    // The main process's background sync, not the page.
    clock.ms += 60_000;
    d.controller.tick();
    await new Promise((r) => setTimeout(r, 20));
    const cloudDir = join(d.dir, "data", "synced", "cloud");
    expect(readdirSync(cloudDir)).toEqual(["log_INVPHONE00001.csv"]);

    const callsBefore = relay.calls.length;
    const taken = await d.service.takeInCloud();
    expect(taken.eventsAdded).toBe(1);
    expect(relay.calls.length).toBe(callsBefore);
    expect((await d.service.getEvents()).some((e) => e.value === "LOC-RFID-DESK")).toBe(true);
    // A second look with nothing new reads nothing.
    expect(await d.service.takeInCloud()).toEqual({ itemsAdded: 0, eventsAdded: 0, collisions: [] });
  });

  it("a place on the desktop and a checkout on a phone land in the conflict queue on both", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    const p = phone(relay);
    await d.service.connectCloud("ana", "pw", "Bench PC");
    await p.service.connectCloud("ana", "pw", "Phone");
    const cell = await d.service.addItem({ description: "NMC 21700 Cell", gtin: GTIN });
    await d.service.syncCloud();
    await p.service.syncCloud();

    await d.service.scan("LOC-BACK-A1");
    await d.service.scan(GTIN);
    await p.service.scan("CMD-CHECKOUT");
    await p.service.scan(GTIN);
    await d.service.syncCloud();
    await p.service.syncCloud();
    await d.service.syncCloud();

    for (const s of [d.service, p.service]) {
      const q = await s.getConflictQueue();
      expect(q.map((c) => c.item_id)).toContain(cell.item_id);
    }
  });

  it("sends requests only to the configured origin, and only while on", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    const c = d.controller as unknown as { guardedFetch: typeof fetch };
    await expect(c.guardedFetch("https://cloud.example.edu/api/v1/ledger/devices")).rejects.toThrow(/network policy/);
    await d.service.connectCloud("ana", "pw", "Bench PC");
    await d.service.syncCloud();
    await expect(c.guardedFetch("https://elsewhere.example/steal")).rejects.toThrow(/network policy/);
    expect(d.controller.refused).toEqual([
      "GET https://cloud.example.edu/api/v1/ledger/devices",
      "GET https://elsewhere.example/steal",
    ]);
    expect(relay.calls.every((u) => u.split(" ")[1].startsWith("https://cloud.example.edu/api/v1/"))).toBe(true);
  });

  it("disconnect revokes the token at the relay, forgets it, and no request follows", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    await d.service.connectCloud("ana", "pw", "Bench PC");
    await d.service.syncCloud();
    await d.service.disconnectCloud();
    expect(relay.calls.at(-1)).toBe(`DELETE ${BASE}/ledger/devices/${d.id}`);
    expect(relay.devices.get(d.id)!.revoked).toBe(true);
    expect(d.config.getIn("cloud", "device_token")).toBe("");
    expect(d.service.cloudStatus()).toMatchObject({ connected: false });
    expect(d.controller.status().notice).toMatch(/revoked/);

    const n = relay.calls.length;
    await d.service.scan("LOC-BACK-A1");
    d.controller.nudge();
    clock.ms += 120_000;
    d.controller.tick();
    await d.service.syncCloud();
    await new Promise((r) => setTimeout(r, 20));
    expect(relay.calls.length).toBe(n);
  });

  it("offline: no request, honest status; back online: syncs at once", async () => {
    const relay = new FakeRelay();
    let online = true;
    const d = await desktop(relay, { baseUrl: BASE, online: () => online });
    await d.service.connectCloud("ana", "pw", "Bench PC");
    await d.service.syncCloud();
    const synced = d.controller.status().lastSyncedUtc;
    d.controller.start();
    d.controller.stop();                    // only to seed wasOnline; ticks are driven by hand

    online = false;
    d.controller.tick();
    const n = relay.calls.length;
    await d.service.scan("LOC-BACK-A1");
    const off = await d.service.syncCloud();
    expect(off.offline).toBe(true);
    expect(relay.calls.length).toBe(n);
    expect(d.controller.status()).toMatchObject({ online: false, lastSyncedUtc: synced });

    online = true;
    tick(5);
    d.controller.tick();                    // the reconnect, not the interval
    await new Promise((r) => setTimeout(r, 20));
    expect(relay.calls.length).toBeGreaterThan(n);
    expect(relay.rows.some((r) => r.json.includes("LOC-BACK-A1"))).toBe(true);
  });

  it("an unreachable cloud is reported, and never moves 'last synced'", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    await d.service.connectCloud("ana", "pw", "Bench PC");
    await d.service.syncCloud();
    const synced = d.controller.status().lastSyncedUtc;
    relay.down = true;
    tick(60);
    const r = await d.service.syncCloud();
    expect(r.ok).toBe(false);
    expect(d.controller.status()).toMatchObject({ reachable: false, lastSyncedUtc: synced });
  });

  it("a background sync runs once an interval, not on every tick", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: BASE });
    await d.service.connectCloud("ana", "pw", "Bench PC");
    d.controller.start();
    d.controller.stop();
    const n = relay.calls.length;
    tick(10);
    d.controller.tick();
    expect(relay.calls.length).toBe(n);
    tick(40);
    d.controller.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(relay.calls.length).toBeGreaterThan(n);
  });

  it("refuses to connect when config.ini names a plain-http remote", async () => {
    const relay = new FakeRelay();
    const d = await desktop(relay, { baseUrl: "http://cloud.example.edu/api/v1" });
    await expect(d.service.connectCloud("ana", "pw", "x")).rejects.toThrow(/https/);
    expect(d.controller.status().lastError).toMatch(/https/);
    expect(relay.calls).toEqual([]);
    expect(existsSync(join(d.dir, "data", "synced", "cloud"))).toBe(false);
  });
});
