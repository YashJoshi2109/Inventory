/**
 * CloudSync, two phones, one relay. The relay here is an in-memory twin of the
 * backend's /api/v1/ledger rules (backend/tests/test_ledger_relay.py proves the
 * real one against PostgreSQL): own rows only, insert-only, dedupe by event_id,
 * a changed resend is a collision, cursor paging. e2e-pwa/ runs the same story
 * through the real backend and two browsers.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { LedgerService } from "../ledgerService.ts";
import { CloudSync, type KeyValueStore } from "../cloudSync.ts";
import { DEFAULT_CONFIG } from "../types.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";

const GTIN = "00614141123452";
const clock = { ms: Date.UTC(2026, 11, 5, 9, 0, 0) };
const iso = () => new Date(clock.ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const tick = (s = 1) => { clock.ms += s * 1000; };

interface Held { id: number; kind: string; device_id: string; event_id: string; json: string }

/** The relay's rules, in memory. */
class FakeRelay {
  rows: Held[] = [];
  devices = new Map<string, { token: string; user: string; revoked?: boolean }>();
  pushes = 0;
  down = false;

  fetch = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (this.down) throw new TypeError("Failed to fetch");
    const u = new URL(String(url), "http://relay");
    const path = u.pathname.replace(/^\/api\/v1/, "");
    const auth = String((init.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", "");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    const device = [...this.devices].find(([, d]) => d.token === auth && !d.revoked)?.[0];

    if (path === "/auth/login" && init.method === "POST") {
      return body.password === "pw" ? json(200, { access_token: `jwt:${body.username}` }) : json(401, { detail: "Incorrect username or password" });
    }
    if (path === "/ledger/devices" && init.method === "POST") {
      if (!auth.startsWith("jwt:")) return json(401, { detail: "Not authenticated" });
      const token = `ldt_${body.device_id}_${Math.random()}`;
      this.devices.set(body.device_id, { token, user: auth.slice(4) });
      return json(201, { device_id: body.device_id, label: body.label, token });
    }
    if (!device && !auth.startsWith("jwt:")) return json(401, { detail: "Unknown or revoked device token" });
    const revoke = /^\/ledger\/devices\/([^/]+)$/.exec(path);
    if (revoke && init.method === "DELETE") {
      // As the backend: a device token may revoke only its own device.
      const id = decodeURIComponent(revoke[1]);
      if (id !== device) return json(403, { detail: "a device token may revoke only its own device" });
      this.devices.get(id)!.revoked = true;
      return new Response(null, { status: 204 });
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
      this.pushes++;
      let accepted = 0, duplicates = 0;
      const collisions: string[] = [];
      for (const [key, kind] of [["items", "items"], ["events", "log"]] as const) {
        for (const r of (body[key] ?? []) as Record<string, string>[]) {
          const own = kind === "items" ? r.event_id.startsWith(`${device}-I-`) : r.device_id === device && r.event_id.startsWith(`${device}-`);
          if (!own) return json(403, { detail: { error: "not yours" } });
          const canon = JSON.stringify(r, Object.keys(r).sort());
          const held = this.rows.find((h) => h.event_id === r.event_id);
          if (!held) { this.rows.push({ id: this.rows.length + 1, kind, device_id: device!, event_id: r.event_id, json: canon }); accepted++; }
          else if (held.json === canon) duplicates++;
          else collisions.push(r.event_id);
        }
      }
      return json(200, { accepted, duplicates, collisions });
    }
    if (path === "/ledger/rows") {
      const since = Number(u.searchParams.get("since") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? 500);
      const found = this.rows.filter((r) => r.id > since).slice(0, limit + 1);
      const page = found.slice(0, limit);
      return json(200, {
        rows: page.map((r) => ({ cursor: r.id, kind: r.kind, device_id: r.device_id, event_id: r.event_id, row: JSON.parse(r.json) })),
        next_cursor: page.length ? page[page.length - 1].id : since,
        has_more: found.length > limit,
      });
    }
    return json(404, { detail: "not found" });
  };
}

function memoryStorage(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

interface Phone { id: string; service: LedgerService; cloud: CloudSync; net: { online: boolean } }

let relay: FakeRelay;

function phone(id: string, user: string, pageSize = 500): Phone {
  const net = { online: true };
  const store = new MemoryLedgerStore({ deviceId: id, now: () => { const t = iso(); tick(); return t; } });
  const cloud = new CloudSync({
    baseUrl: "/api/v1", deviceId: id, fetchImpl: relay.fetch as typeof fetch, storage: memoryStorage(),
    now: () => clock.ms, online: () => net.online, pageSize, batchSize: 3,
  });
  const service = new LedgerService({ store, cloud, now: () => clock.ms, config: { ...DEFAULT_CONFIG, ambiguitySeconds: 10 } });
  service.setUser(user);
  return { id, service, cloud, net };
}

async function syncAll(...xs: Phone[]) {
  for (const x of xs) {
    const r = await x.service.syncCloud();
    expect(r.ok, r.error).toBe(true);
  }
}

beforeEach(() => {
  relay = new FakeRelay();
  clock.ms = Date.UTC(2026, 11, 5, 9, 0, 0);
});

describe("CloudSync: two phones through the relay", () => {
  it("connects with a sign-in, keeps only the device token", async () => {
    const a = phone("INVAAAA", "alice");
    expect(a.service.cloudStatus()).toMatchObject({ connected: false, lastSyncedUtc: null });
    await expect(a.service.connectCloud("alice", "wrong", "Alice's phone")).rejects.toThrow(/Incorrect/);
    const s = await a.service.connectCloud("alice", "pw", "Alice's phone");
    expect(s).toMatchObject({ connected: true, label: "Alice's phone", endpoint: "/api/v1" });
    expect(relay.devices.get("INVAAAA")?.user).toBe("alice");
  });

  it("offline scans converge after reconnect, and a near-simultaneous place/take is queued on both", async () => {
    const a = phone("INVAAAA", "alice");
    const b = phone("INVBBBB", "bob");
    await a.service.connectCloud("alice", "pw", "A");
    await b.service.connectCloud("bob", "pw", "B");
    const cell = await a.service.addItem({ description: "NMC 21700 Cell", gtin: GTIN });
    await syncAll(a, b);
    expect((await b.service.getItems()).map((i) => i.item_id)).toEqual([cell.item_id]);

    // Both phones go offline and work on.
    a.net.online = false; b.net.online = false;
    await a.service.scan("LOC-BACK-A1");
    const t0 = clock.ms;
    const placed = await a.service.scan(GTIN);
    clock.ms = t0 + 3000;
    const taken = await b.service.scan(GTIN, { mode: "checkout" });
    const offline = await a.service.syncCloud();
    expect(offline).toMatchObject({ ok: false, offline: true });
    expect(relay.rows.filter((r) => r.kind === "log")).toHaveLength(0);
    expect((await a.service.getStatus()).rows[0].status).toBe("on-shelf-LOC-BACK-A1");
    expect((await b.service.getStatus()).rows[0].status).toBe("checked-out-by-bob");

    // Back online.
    a.net.online = true; b.net.online = true;
    await syncAll(a, b, a);
    const sa = (await a.service.getStatus()).rows;
    const sb = (await b.service.getStatus()).rows;
    expect(sa).toEqual(sb);
    expect(sa[0]).toMatchObject({ item_id: cell.item_id, status: "conflict" });
    const ids = [placed, taken].map((o) => (o.result === "logged" ? o.event.event_id : "")).sort();
    for (const x of [a, b]) {
      const q = await x.service.getConflictQueue();
      expect(q.map((c) => [c.kind, [...c.event_ids].sort()])).toEqual([["conflict", ids]]);
    }
    // Each phone pushed only its own rows.
    expect(relay.rows.every((r) => r.event_id.startsWith(r.device_id + "-"))).toBe(true);
  });

  it("is idempotent: a second sync pushes nothing and imports nothing", async () => {
    const a = phone("INVAAAA", "alice");
    const b = phone("INVBBBB", "bob");
    await a.service.connectCloud("alice", "pw", "A");
    await b.service.connectCloud("bob", "pw", "B");
    await a.service.scan("LOC-BACK-A1");
    await syncAll(a, b);
    const again = await a.service.syncCloud();
    expect(again).toMatchObject({ ok: true, pushed: { items: 0, events: 0 }, imported: { items: 0, events: 0 } });
    const bAgain = await b.service.syncCloud();
    expect(bAgain.imported.events).toBe(0);
  });

  it("pages through the relay with a cursor and resumes from it", async () => {
    const a = phone("INVAAAA", "alice");
    const b = phone("INVBBBB", "bob", 4);
    await a.service.connectCloud("alice", "pw", "A");
    await b.service.connectCloud("bob", "pw", "B");
    for (let i = 0; i < 10; i++) await a.service.scan("LOC-BACK-A1");
    const pushed = await a.service.syncCloud();
    expect(pushed.pushed.events).toBe(10);
    expect(relay.pushes).toBe(4);                                     // batches of 3
    const r = await b.service.syncCloud();
    expect(r.imported.events).toBe(10);
    expect(b.cloud.status().cursor).toBe(10);
    await a.service.scan("LOC-BACK-A1");
    await a.service.syncCloud();
    expect((await b.service.syncCloud()).pulled).toBe(1);
  });

  it("says when it last synced, honestly: an offline or failed attempt does not move it", async () => {
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    await a.service.syncCloud();
    const first = a.cloud.status().lastSyncedUtc;
    expect(first).toBe(iso());
    tick(60);
    relay.down = true;
    const failed = await a.service.syncCloud();
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/not answering/);
    expect(a.cloud.status()).toMatchObject({ lastSyncedUtc: first, lastError: failed.error });
    // Scanning goes on regardless.
    expect((await a.service.scan("LOC-BACK-A1")).result).toBe("armed");
  });

  it("disconnect revokes this phone's token at the relay with the token itself, then forgets it", async () => {
    const calls: string[] = [];
    const inner = relay.fetch;
    relay.fetch = async (url, init = {}) => { calls.push(`${init.method ?? "GET"} ${String(url)}`); return inner(url, init); };
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    const token = relay.devices.get("INVAAAA")!.token;
    calls.length = 0;

    await a.service.disconnectCloud();

    expect(calls).toEqual(["DELETE /api/v1/ledger/devices/INVAAAA"]);
    expect(relay.devices.get("INVAAAA")!.revoked).toBe(true);
    const s = a.service.cloudStatus()!;
    expect(s.connected).toBe(false);
    expect(s.notice).toBe("Cloud sync is off. The cloud revoked this phone's token; the rows it already sent stay there.");
    // The old token is refused from now on.
    const r = await relay.fetch("/api/v1/ledger/rows?since=0", { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(401);
  });

  it("disconnect forgets the token even when the relay cannot be reached, and says the revoke did not happen", async () => {
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    relay.down = true;

    await a.service.disconnectCloud();

    expect(relay.devices.get("INVAAAA")!.revoked).toBeFalsy();
    const s = a.service.cloudStatus()!;
    expect(s.connected).toBe(false);
    expect(s.notice).toMatch(/^Cloud sync is off here, but the cloud could not revoke the token \(the cloud is not answering/);
    expect(s.notice).toMatch(/An admin can revoke INVAAAA in the cloud\.$/);
  });

  it("disconnect while offline does not try the relay, forgets the token, and says so", async () => {
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    a.net.online = false;
    const before = relay.devices.get("INVAAAA")!;

    await a.service.disconnectCloud();

    expect(before.revoked).toBeFalsy();
    expect(a.service.cloudStatus()).toMatchObject({ connected: false });
    expect(a.service.cloudStatus()!.notice).toMatch(/could not revoke the token \(offline\)/);
  });

  it("a new connect clears the last disconnect notice", async () => {
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    await a.service.disconnectCloud();
    await a.service.connectCloud("alice", "pw", "A");
    expect(a.service.cloudStatus()!.notice).toBeNull();
  });

  it("forgets a token the relay refuses, and says so", async () => {
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    relay.devices.delete("INVAAAA");
    const r = await a.service.syncCloud();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/connect again/);
    expect(a.cloud.status().connected).toBe(false);
  });

  it("runs outside a browser: absolute URL, Node fetch shape, the token kept only where the caller says", async () => {
    // How the desktop program's main process would use it: no window, no
    // localStorage, its own config-backed store, an absolute base URL.
    expect(typeof (globalThis as { window?: unknown }).window).toBe("undefined");
    const config = new Map<string, string>();
    const seen: string[] = [];
    const store = new MemoryLedgerStore({ deviceId: "INVDESK1", now: () => { const t = iso(); tick(); return t; } });
    const cloud = new CloudSync({
      baseUrl: "https://lab.example.edu/api/v1/",
      deviceId: "INVDESK1",
      fetchImpl: ((url: string, init?: RequestInit) => { seen.push(String(url)); return relay.fetch(url, init); }) as typeof fetch,
      storage: { getItem: (k) => config.get(k) ?? null, setItem: (k, v) => void config.set(k, v), removeItem: (k) => void config.delete(k) },
    });
    const service = new LedgerService({ store, cloud, now: () => clock.ms });
    service.setUser("desk");
    await service.connectCloud("desk", "pw", "Bench laptop");
    await service.scan("LOC-BACK-A1");
    expect((await service.syncCloud()).ok).toBe(true);
    expect(seen.every((u) => u.startsWith("https://lab.example.edu/api/v1/"))).toBe(true);
    expect(JSON.parse(config.get("raid_ledger_cloud:INVDESK1")!).token).toMatch(/^ldt_/);
    expect(relay.rows.map((r) => r.event_id)).toEqual(["INVDESK1-000001"]);
  });

  it("reports a relay collision rather than overwriting", async () => {
    const a = phone("INVAAAA", "alice");
    await a.service.connectCloud("alice", "pw", "A");
    await a.service.scan("LOC-BACK-A1");
    await a.service.syncCloud();
    // The relay holds a different payload under our id (e.g. a reinstall reused the device id).
    relay.rows[0].json = relay.rows[0].json.replace("LOC-BACK-A1", "LOC-BACK-A2");
    relay.rows[0].event_id = "INVAAAA-000002";
    await a.service.scan("LOC-BACK-A1");
    const r = await a.service.syncCloud();
    expect(r.relayCollisions).toEqual(["INVAAAA-000002"]);
  });
});
