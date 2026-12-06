/**
 * The LLRP client (src/llrp) against its byte layouts and against the
 * simulated R700 over real TCP on 127.0.0.1. Timings are shrunk to tens of
 * milliseconds so reconnects and dead-link detection run in real time.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  ContentSelectorBit, FrameReader, LlrpFrameError, MAX_MESSAGE_BYTES, MESSAGE_HEADER_BYTES, MessageType,
  ParamType, PROTOCOL_EPC_C1G2, REPORT_CONTENT_FLAGS, REPORT_TRIGGER_N_TAGS_OR_END_OF_AISPEC, StatusCode,
  buildAddRospec, buildConnectionAttemptNotification, buildRoAccessReport, buildSetReaderConfigKeepalive,
  buildStatusBody, buildTagReportData, decodeAddRospec, decodeConnectionAttempt, decodeKeepaliveInterval,
  decodeLlrpStatus, decodeRoAccessReport, encodeMessage, tlv,
} from "../llrp/codec.ts";
import { LlrpReader, REASON_NO_HOST, REASON_STOPPED, ROSPEC_ID, type LiveRead, type LlrpStatus } from "../llrp/client.ts";
import { SimulatedR700 } from "../llrp/simulator.ts";

const EPC = "30340242201D8840009EFB3A";
const EPC_2 = "3034257BF7194E4000001A85";
const LAST_SEEN_US = 1_780_000_000_123_456n;

describe("codec: framing", () => {
  it("round-trips a message through encodeMessage and FrameReader", () => {
    const body = Uint8Array.of(1, 2, 3);
    const raw = encodeMessage(MessageType.ADD_ROSPEC, 0xdeadbeef, body);
    expect(raw.length).toBe(MESSAGE_HEADER_BYTES + body.length);
    expect(raw[0]).toBe(0x04);
    expect(raw[1]).toBe(MessageType.ADD_ROSPEC);
    expect(new FrameReader().push(raw)).toEqual([{ type: MessageType.ADD_ROSPEC, id: 0xdeadbeef, body }]);
  });

  it("reassembles a message split across three chunks", () => {
    const raw = encodeMessage(MessageType.RO_ACCESS_REPORT, 7, buildRoAccessReport([{ epc: EPC, antenna: 1, peakRssiDbm: -50 }]));
    const frames = new FrameReader();
    expect(frames.push(raw.subarray(0, 4))).toEqual([]);
    expect(frames.push(raw.subarray(4, 15))).toEqual([]);
    const [message] = frames.push(raw.subarray(15));
    expect(message?.id).toBe(7);
    expect(decodeRoAccessReport(message?.body ?? new Uint8Array()).reads[0]?.epc).toBe(EPC);
    expect(frames.pending).toBe(0);
  });

  it("splits two messages that arrive in one chunk, keeping a trailing partial", () => {
    const a = encodeMessage(MessageType.KEEPALIVE, 1, new Uint8Array(0));
    const b = encodeMessage(MessageType.KEEPALIVE, 2, new Uint8Array(0));
    const c = encodeMessage(MessageType.KEEPALIVE, 3, new Uint8Array(0));
    const chunk = new Uint8Array([...a, ...b, ...c.subarray(0, 3)]);
    const frames = new FrameReader();
    expect(frames.push(chunk).map((m) => m.id)).toEqual([1, 2]);
    expect(frames.push(c.subarray(3)).map((m) => m.id)).toEqual([3]);
  });

  it("refuses a declared length over 1 MiB or under the header size", () => {
    const over = encodeMessage(MessageType.RO_ACCESS_REPORT, 1, new Uint8Array(0));
    new DataView(over.buffer).setUint32(2, MAX_MESSAGE_BYTES + 1);
    expect(() => new FrameReader().push(over)).toThrow(LlrpFrameError);
    const under = encodeMessage(MessageType.RO_ACCESS_REPORT, 1, new Uint8Array(0));
    new DataView(under.buffer).setUint32(2, MESSAGE_HEADER_BYTES - 1);
    expect(() => new FrameReader().push(under)).toThrow(LlrpFrameError);
  });
});

describe("codec: requests", () => {
  it("builds an ADD_ROSPEC a reader decodes back to what was asked for", () => {
    expect(decodeAddRospec(buildAddRospec(9, [1, 3]))).toEqual({
      rospecId: 9, antennas: [1, 3], startTrigger: 1, stopTrigger: 0, protocolId: PROTOCOL_EPC_C1G2,
      reportTrigger: REPORT_TRIGGER_N_TAGS_OR_END_OF_AISPEC, reportN: 1, contentFlags: REPORT_CONTENT_FLAGS,
    });
    expect(decodeAddRospec(buildAddRospec(1, []))?.antennas).toEqual([0]);
  });

  it("asks for exactly antenna, peak RSSI, first/last seen and seen count", () => {
    const flags = decodeAddRospec(buildAddRospec(1, [0]))?.contentFlags ?? 0;
    for (const bit of [ContentSelectorBit.ANTENNA_ID, ContentSelectorBit.PEAK_RSSI, ContentSelectorBit.FIRST_SEEN_TIMESTAMP,
      ContentSelectorBit.LAST_SEEN_TIMESTAMP, ContentSelectorBit.TAG_SEEN_COUNT]) expect(flags & bit).toBe(bit);
    for (const bit of [ContentSelectorBit.RO_SPEC_ID, ContentSelectorBit.SPEC_INDEX, ContentSelectorBit.CHANNEL_INDEX,
      ContentSelectorBit.ACCESS_SPEC_ID]) expect(flags & bit).toBe(0);
  });

  it("round-trips the keepalive interval, statuses and the connection greeting", () => {
    expect(decodeKeepaliveInterval(buildSetReaderConfigKeepalive(2500))).toBe(2500);
    expect(decodeLlrpStatus(buildStatusBody(StatusCode.DEVICE_ERROR, "antenna 3 not connected")))
      .toEqual({ code: StatusCode.DEVICE_ERROR, description: "antenna 3 not connected" });
    expect(decodeLlrpStatus(new Uint8Array(0))).toBeNull();
    expect(decodeConnectionAttempt(buildConnectionAttemptNotification(2, 1n))).toBe(2);
    expect(decodeConnectionAttempt(tlv(ParamType.READER_EVENT_NOTIFICATION_DATA))).toBeNull();
  });
});

describe("codec: RO_ACCESS_REPORT", () => {
  it("decodes a TagReportData carrying EPC-96", () => {
    const body = buildRoAccessReport([{ epc: EPC, antenna: 2, peakRssiDbm: -61, tagSeenCount: 4, lastSeenUtcUs: LAST_SEEN_US }]);
    expect(decodeRoAccessReport(body)).toEqual({
      reads: [{ epc: EPC, antenna: 2, peakRssiDbm: -61, tagSeenCount: 4, lastSeenUtcUs: LAST_SEEN_US }],
      skipped: 0,
    });
  });

  it("decodes a TagReportData carrying EPCData with a non-96-bit EPC", () => {
    const epc128 = "E2801160600002084E7A1B2C3D4E5F60";
    const body = buildRoAccessReport([{ epc: epc128, antenna: 1, peakRssiDbm: -40 }]);
    const { reads } = decodeRoAccessReport(body);
    expect(reads).toEqual([{ epc: epc128, antenna: 1, peakRssiDbm: -40, tagSeenCount: 1, lastSeenUtcUs: null }]);
  });

  it("skips a custom parameter inside TagReportData and next to it", () => {
    const impinjVendor = Uint8Array.of(0, 0, 0x63, 0x19, 0, 0, 0, 56, 0xaa, 0xbb);
    const custom = tlv(ParamType.CUSTOM, impinjVendor);
    const tag = buildTagReportData({ epc: EPC, antenna: 1, peakRssiDbm: -50 });
    const withCustom = tlv(ParamType.TAG_REPORT_DATA, tag.subarray(4), custom);
    const { reads, skipped } = decodeRoAccessReport(new Uint8Array([...custom, ...withCustom]));
    expect(skipped).toBe(0);
    expect(reads.map((r) => r.epc)).toEqual([EPC]);
  });

  it("skips and counts a report missing PeakRSSI rather than defaulting it", () => {
    const body = buildRoAccessReport([
      { epc: EPC, antenna: 1 },
      { epc: EPC_2, peakRssiDbm: -50 },
      { epc: EPC_2, antenna: 1, peakRssiDbm: -50 },
    ]);
    const { reads, skipped } = decodeRoAccessReport(body);
    expect(skipped).toBe(2);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.peakRssiDbm).toBe(-50);
  });

  it("skips a TagReportData with an unknown TV type, and a truncated report, without throwing", () => {
    const tag = buildTagReportData({ epc: EPC, antenna: 1, peakRssiDbm: -50 });
    const unknownTv = tlv(ParamType.TAG_REPORT_DATA, tag.subarray(4), Uint8Array.of(0x80 | 0x7e, 1, 2));
    expect(decodeRoAccessReport(unknownTv)).toEqual({ reads: [], skipped: 1 });
    expect(decodeRoAccessReport(tag.subarray(0, tag.length - 3)).skipped).toBe(1);
    expect(decodeRoAccessReport(Uint8Array.of(0xff, 0xff, 0xff))).toEqual({ reads: [], skipped: 1 });
  });
});

// ----------------------------------------------------------- live sessions

const FAST = { reconnectMs: 60, responseTimeoutMs: 400, keepaliveMs: 40 } as const;

interface Harness {
  sim: SimulatedR700;
  port: number;
  reader: LlrpReader;
  batches: LiveRead[][];
  states: LlrpStatus["state"][];
}

const live: { sims: SimulatedR700[]; readers: LlrpReader[] } = { sims: [], readers: [] };

afterEach(async () => {
  await Promise.all(live.readers.splice(0).map((r) => r.stop()));
  await Promise.all(live.sims.splice(0).map((s) => s.stop()));
});

async function harness(opts: { antennas?: number[]; keepaliveMs?: number; setup?: (sim: SimulatedR700) => void } = {}): Promise<Harness> {
  const sim = new SimulatedR700();
  live.sims.push(sim);
  opts.setup?.(sim);
  const port = await sim.start();
  const batches: LiveRead[][] = [];
  const states: LlrpStatus["state"][] = [];
  const reader = new LlrpReader({
    host: "127.0.0.1", port, readerId: "dock-door", antennas: opts.antennas,
    onReads: (reads) => batches.push(reads),
    onStatus: (s) => { if (states.at(-1) !== s.state) states.push(s.state); },
    ...FAST,
    keepaliveMs: opts.keepaliveMs ?? FAST.keepaliveMs,
  });
  live.readers.push(reader);
  return { sim, port, reader, batches, states };
}

/** What the client sent apart from keepalive acks, which interleave with setup by timing alone. */
const requests = (sim: SimulatedR700) => sim.received.filter((t) => t !== MessageType.KEEPALIVE_ACK);

const online = (reader: LlrpReader) => vi.waitFor(() => expect(reader.status().state).toBe("online"), { timeout: 2000 });

describe("LlrpReader against the simulated R700", () => {
  it("connects, sets up its ROSpec in order and goes online", async () => {
    const h = await harness({ antennas: [1, 2] });
    h.reader.start();
    expect(h.reader.status().state).toBe("connecting");
    await online(h.reader);
    expect(h.states).toEqual(["connecting", "online"]);
    expect(requests(h.sim)).toEqual([
      MessageType.SET_READER_CONFIG, MessageType.DELETE_ROSPEC, MessageType.ADD_ROSPEC,
      MessageType.ENABLE_ROSPEC, MessageType.START_ROSPEC,
    ]);
    expect(h.sim.addRospec).toMatchObject({ rospecId: ROSPEC_ID, antennas: [1, 2], contentFlags: REPORT_CONTENT_FLAGS, reportN: 1 });
    expect(h.sim.startedRospecs).toEqual([ROSPEC_ID]);
    expect(h.sim.keepaliveIntervalMs).toBe(FAST.keepaliveMs);
    expect(h.reader.status().connectedAtMs).not.toBeNull();
  });

  it("delivers each report's reads as one batch", async () => {
    const h = await harness();
    h.reader.start();
    await online(h.reader);
    h.sim.emitTags([
      { epc: EPC, antenna: 1, rssi: -52, count: 3, lastSeenMs: 1_780_000_000_123 },
      { epc: EPC_2, antenna: 2, rssi: -70 },
    ]);
    await vi.waitFor(() => expect(h.batches).toHaveLength(1));
    expect(h.batches[0]).toEqual([
      { epc: EPC, antenna: "1", rssi: -52, count: 3, readerId: "dock-door", tsMs: 1_780_000_000_123 },
      { epc: EPC_2, antenna: "2", rssi: -70, count: 1, readerId: "dock-door", tsMs: expect.any(Number) },
    ]);
    expect(h.reader.status()).toMatchObject({ reports: 1, reads: 2, skipped: 0 });
  });

  it("counts a garbage report as skipped and stays online", async () => {
    const h = await harness();
    h.reader.start();
    await online(h.reader);
    h.sim.sendReport(Uint8Array.of(0xde, 0xad));
    h.sim.sendReport(buildRoAccessReport([{ epc: EPC, antenna: 1 }]));
    await vi.waitFor(() => expect(h.reader.status().reports).toBe(2));
    expect(h.reader.status()).toMatchObject({ state: "online", skipped: 2, reads: 0 });
    expect(h.batches).toEqual([]);
  });

  it("answers every KEEPALIVE with a KEEPALIVE_ACK of the same id", async () => {
    const h = await harness();
    h.reader.start();
    await online(h.reader);
    await vi.waitFor(() => expect(h.sim.keepaliveAcks).toBeGreaterThanOrEqual(3));
    expect(h.sim.received.filter((t) => t === MessageType.KEEPALIVE_ACK).length).toBeGreaterThanOrEqual(h.sim.keepaliveAcks);
    expect(h.reader.status().state).toBe("online");
  });

  it("goes offline when the reader vanishes and reconnects when it is back on the same port", async () => {
    const h = await harness();
    h.reader.start();
    await online(h.reader);
    await h.sim.stop();
    await vi.waitFor(() => expect(h.reader.status().state).toBe("offline"));
    expect(h.reader.status().reason).toMatch(/connection to reader lost|unreachable/);
    expect(h.reader.status().connectedAtMs).toBeNull();

    const back = new SimulatedR700();
    live.sims.push(back);
    await back.start(h.port);
    await online(h.reader);
    expect(requests(back)).toEqual([
      MessageType.SET_READER_CONFIG, MessageType.DELETE_ROSPEC, MessageType.ADD_ROSPEC,
      MessageType.ENABLE_ROSPEC, MessageType.START_ROSPEC,
    ]);
  });

  it("goes offline with the reason when the reader refuses the connection", async () => {
    const h = await harness({ setup: (sim) => sim.rejectConnection(2) });
    h.reader.start();
    await vi.waitFor(() => expect(h.reader.status().reason).toContain("another client is connected"));
    expect(h.reader.status().state).toBe("offline");
    expect(h.sim.received).toEqual([]);
  });

  it("goes offline with the reader's error text when ADD_ROSPEC fails, then retries", async () => {
    const h = await harness({ setup: (sim) => sim.failNext(MessageType.ADD_ROSPEC, "antenna 4 is not connected") });
    h.reader.start();
    await vi.waitFor(() => expect(h.reader.status().reason).toContain("antenna 4 is not connected"));
    expect(h.reader.status().reason).toContain("ADD_ROSPEC failed");
    expect(h.states).toContain("offline");
    expect(h.states).not.toContain("online");
    await online(h.reader);
  });

  it("goes offline when the link falls silent", async () => {
    const h = await harness();
    h.reader.start();
    await online(h.reader);
    h.sim.dropKeepalives = true;
    await vi.waitFor(() => expect(h.reader.status().state).toBe("offline"), { timeout: 2000 });
    expect(h.reader.status().reason).toContain(`no keepalive or report from reader for ${FAST.keepaliveMs * 3} ms`);
  });

  it("stop() removes its ROSpec, sends CLOSE_CONNECTION and does not reconnect", async () => {
    const h = await harness();
    h.reader.start();
    await online(h.reader);
    await h.reader.stop();
    expect(h.reader.status()).toMatchObject({ state: "offline", reason: REASON_STOPPED });
    expect(requests(h.sim).slice(-3)).toEqual([MessageType.DISABLE_ROSPEC, MessageType.DELETE_ROSPEC, MessageType.CLOSE_CONNECTION]);
    const count = h.sim.received.length;
    await new Promise((resolve) => setTimeout(resolve, FAST.reconnectMs * 4));
    expect(h.sim.received.length).toBe(count);
    expect(h.sim.connected).toBe(false);
  });

  it("stays offline with a reason when no host is configured", () => {
    const reader = new LlrpReader({ host: "  ", readerId: "r", onReads: () => undefined });
    reader.start();
    expect(reader.status()).toMatchObject({ state: "offline", reason: REASON_NO_HOST });
  });
});
