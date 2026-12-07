/**
 * The subset of LLRP 1.0.1 (EPCglobal Low Level Reader Protocol) that the
 * ledger needs to read tags from an Impinj R700, as pure byte functions.
 *
 * No I/O and no timers live here, so every byte layout can be tested on its
 * own and the same code serves both the client (client.ts) and the fake
 * reader the tests and the desktop e2e talk to (simulator.ts).
 *
 * Layouts were checked against the LLRP 1.0.1 specification as transcribed
 * by sllurp (llrp_proto.py) and llrpjs (def.ts); this is an independent
 * implementation, not a port of either.
 *
 * Wire format, all big-endian:
 * - Message header, 10 bytes: 3 reserved bits + 3-bit version + 10-bit type,
 *   u32 length of the whole message, u32 message id.
 * - TLV parameter: 6 reserved bits + 10-bit type, u16 length of the whole
 *   parameter, then the value. Anything unknown can be skipped by length.
 * - TV parameter: one byte with the high bit set and a 7-bit type, then a
 *   value whose length is fixed by the type. An unknown TV type cannot be
 *   skipped, because nothing on the wire says how long it is.
 */

/** LLRP protocol version 1 is LLRP 1.0.1, which every R700 firmware speaks. */
export const LLRP_VERSION = 1;
export const MESSAGE_HEADER_BYTES = 10;
/**
 * The largest message we accept. A real RO_ACCESS_REPORT with N=1 is a few
 * dozen bytes; a declared length above this is a corrupt stream or not LLRP,
 * and buffering it would let a bad peer make us allocate without bound.
 */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

export const TLV_HEADER_BYTES = 4;
export const TV_HEADER_BYTES = 1;

const TYPE_BITS_MASK = 0x3ff;
const VERSION_SHIFT = 10;
const TV_FLAG = 0x80;
const TV_TYPE_MASK = 0x7f;
const BITS_PER_BYTE = 8;
const EPC96_BYTES = 12;
/** EPCData's leading u16 bit count. */
const EPC_LENGTH_FIELD_BYTES = 2;
/** LLRPStatus: u16 code, u16 description byte count, then the UTF-8 text. */
const STATUS_FIXED_BYTES = 4;
/** ROSpec: u32 ROSpecID, u8 priority, u8 current state, then parameters. */
const ROSPEC_FIXED_BYTES = 6;
/** ROReportSpec: u8 trigger, u16 N, then parameters. */
const RO_REPORT_SPEC_FIXED_BYTES = 3;
/** InventoryParameterSpec: u16 id, u8 protocol, then parameters. */
const INVENTORY_PARAMETER_SPEC_FIXED_BYTES = 3;
/** KeepaliveSpec: u8 trigger type, u32 interval in ms. */
const KEEPALIVE_SPEC_BYTES = 5;
/** SET_READER_CONFIG's leading byte holding the ResetToFactoryDefaults bit. */
const RESET_FLAG_BYTES = 1;
const U16_BYTES = 2;
const U32_BYTES = 4;

/** LLRP message types used by the client and the simulator. */
export const MessageType = {
  GET_READER_CAPABILITIES: 1,
  SET_READER_CONFIG: 3,
  CLOSE_CONNECTION_RESPONSE: 4,
  GET_READER_CAPABILITIES_RESPONSE: 11,
  SET_READER_CONFIG_RESPONSE: 13,
  CLOSE_CONNECTION: 14,
  ADD_ROSPEC: 20,
  DELETE_ROSPEC: 21,
  START_ROSPEC: 22,
  STOP_ROSPEC: 23,
  ENABLE_ROSPEC: 24,
  DISABLE_ROSPEC: 25,
  ADD_ROSPEC_RESPONSE: 30,
  DELETE_ROSPEC_RESPONSE: 31,
  START_ROSPEC_RESPONSE: 32,
  STOP_ROSPEC_RESPONSE: 33,
  ENABLE_ROSPEC_RESPONSE: 34,
  DISABLE_ROSPEC_RESPONSE: 35,
  RO_ACCESS_REPORT: 61,
  KEEPALIVE: 62,
  READER_EVENT_NOTIFICATION: 63,
  ENABLE_EVENTS_AND_REPORTS: 64,
  KEEPALIVE_ACK: 72,
  ERROR_MESSAGE: 100,
} as const;

/** The response type the reader answers each request type with. */
export const RESPONSE_TYPE: Readonly<Record<number, number>> = {
  [MessageType.GET_READER_CAPABILITIES]: MessageType.GET_READER_CAPABILITIES_RESPONSE,
  [MessageType.SET_READER_CONFIG]: MessageType.SET_READER_CONFIG_RESPONSE,
  [MessageType.CLOSE_CONNECTION]: MessageType.CLOSE_CONNECTION_RESPONSE,
  [MessageType.ADD_ROSPEC]: MessageType.ADD_ROSPEC_RESPONSE,
  [MessageType.DELETE_ROSPEC]: MessageType.DELETE_ROSPEC_RESPONSE,
  [MessageType.START_ROSPEC]: MessageType.START_ROSPEC_RESPONSE,
  [MessageType.STOP_ROSPEC]: MessageType.STOP_ROSPEC_RESPONSE,
  [MessageType.ENABLE_ROSPEC]: MessageType.ENABLE_ROSPEC_RESPONSE,
  [MessageType.DISABLE_ROSPEC]: MessageType.DISABLE_ROSPEC_RESPONSE,
};

/** TLV parameter types. */
export const ParamType = {
  UTC_TIMESTAMP: 128,
  RO_SPEC: 177,
  RO_BOUNDARY_SPEC: 178,
  RO_SPEC_START_TRIGGER: 179,
  PERIODIC_TRIGGER_VALUE: 180,
  RO_SPEC_STOP_TRIGGER: 182,
  AI_SPEC: 183,
  AI_SPEC_STOP_TRIGGER: 184,
  INVENTORY_PARAMETER_SPEC: 186,
  KEEPALIVE_SPEC: 220,
  ANTENNA_CONFIGURATION: 222,
  EVENTS_AND_REPORTS: 226,
  RO_REPORT_SPEC: 237,
  TAG_REPORT_CONTENT_SELECTOR: 238,
  TAG_REPORT_DATA: 240,
  EPC_DATA: 241,
  READER_EVENT_NOTIFICATION_DATA: 246,
  CONNECTION_ATTEMPT_EVENT: 256,
  LLRP_STATUS: 287,
  CUSTOM: 1023,
} as const;

/** TV parameter types (the 7-bit type after the high bit). */
export const TvType = {
  ANTENNA_ID: 1,
  FIRST_SEEN_TIMESTAMP_UTC: 2,
  FIRST_SEEN_TIMESTAMP_UPTIME: 3,
  LAST_SEEN_TIMESTAMP_UTC: 4,
  LAST_SEEN_TIMESTAMP_UPTIME: 5,
  PEAK_RSSI: 6,
  CHANNEL_INDEX: 7,
  TAG_SEEN_COUNT: 8,
  RO_SPEC_ID: 9,
  INVENTORY_PARAMETER_SPEC_ID: 10,
  C1G2_CRC: 11,
  C1G2_PC: 12,
  EPC_96: 13,
  SPEC_INDEX: 14,
  ACCESS_SPEC_ID: 16,
  OP_SPEC_ID: 17,
  C1G2_SINGULATION_DETAILS: 18,
} as const;

/**
 * Value length in bytes of every TV type LLRP 1.0.1 can put in a
 * TagReportData. These are the only ones a decoder can step over; any other
 * TV type ends decoding of that TagReportData.
 */
const TV_VALUE_BYTES: Readonly<Record<number, number>> = {
  [TvType.ANTENNA_ID]: 2,
  [TvType.FIRST_SEEN_TIMESTAMP_UTC]: 8,
  [TvType.FIRST_SEEN_TIMESTAMP_UPTIME]: 8,
  [TvType.LAST_SEEN_TIMESTAMP_UTC]: 8,
  [TvType.LAST_SEEN_TIMESTAMP_UPTIME]: 8,
  [TvType.PEAK_RSSI]: 1,
  [TvType.CHANNEL_INDEX]: 2,
  [TvType.TAG_SEEN_COUNT]: 2,
  [TvType.RO_SPEC_ID]: 4,
  [TvType.INVENTORY_PARAMETER_SPEC_ID]: 2,
  [TvType.C1G2_CRC]: 2,
  [TvType.C1G2_PC]: 2,
  [TvType.EPC_96]: EPC96_BYTES,
  [TvType.SPEC_INDEX]: 2,
  [TvType.ACCESS_SPEC_ID]: 4,
  [TvType.OP_SPEC_ID]: 2,
  [TvType.C1G2_SINGULATION_DETAILS]: 4,
};

/** LLRPStatus codes this code produces or checks, LLRP 1.0.1 section 14.2.1. */
export const StatusCode = {
  SUCCESS: 0,
  PARAMETER_ERROR: 100,
  UNSUPPORTED_MESSAGE: 109,
  DEVICE_ERROR: 401,
} as const;
/** ConnectionAttemptEvent status meaning the reader accepted this client. */
export const CONNECTION_SUCCESS = 0;
/** ConnectionAttemptEvent failure statuses, LLRP 1.0.1 section 13.2.6.11. */
export const ConnectionAttemptStatus = {
  SUCCESS: CONNECTION_SUCCESS,
  READER_INITIATED_EXISTS: 1,
  CLIENT_INITIATED_EXISTS: 2,
  OTHER_FAILURE: 3,
  ANOTHER_CONNECTION_ATTEMPTED: 4,
} as const;

/** ROSpecID 0 in DELETE/ENABLE/DISABLE/START means every ROSpec on the reader. */
export const ALL_ROSPECS = 0;
/** AntennaID 0 in an AISpec means every antenna the reader has. */
export const ALL_ANTENNAS = 0;

const ROSPEC_PRIORITY = 0;
const ROSPEC_STATE_DISABLED = 0;
const START_TRIGGER_IMMEDIATE = 1;
const STOP_TRIGGER_NULL = 0;
const AISPEC_STOP_TRIGGER_NULL = 0;
const NO_DURATION = 0;
const INVENTORY_PARAMETER_SPEC_ID = 1;
/** AirProtocol EPCGlobalClass1Gen2 (UHF Gen2, what the R700 reads). */
export const PROTOCOL_EPC_C1G2 = 1;
/** ROReportTrigger "Upon N TagReportData Parameters or End of AISpec". */
export const REPORT_TRIGGER_N_TAGS_OR_END_OF_AISPEC = 1;
/**
 * N=1: the reader sends a report for every tag singulation instead of
 * batching, so a tag shows up in the ledger as soon as it is seen.
 */
export const REPORT_EVERY_N_TAGS = 1;
const KEEPALIVE_TRIGGER_PERIODIC = 1;
const RESET_TO_FACTORY_DEFAULTS_NO = 0;

/**
 * Bits of TagReportContentSelector's u16 flags word, most significant first
 * in the order LLRP 1.0.1 lists the Enable* fields.
 */
export const ContentSelectorBit = {
  RO_SPEC_ID: 1 << 15,
  SPEC_INDEX: 1 << 14,
  INVENTORY_PARAMETER_SPEC_ID: 1 << 13,
  ANTENNA_ID: 1 << 12,
  CHANNEL_INDEX: 1 << 11,
  PEAK_RSSI: 1 << 10,
  FIRST_SEEN_TIMESTAMP: 1 << 9,
  LAST_SEEN_TIMESTAMP: 1 << 8,
  TAG_SEEN_COUNT: 1 << 7,
  ACCESS_SPEC_ID: 1 << 6,
} as const;

/** What the ledger needs in every report: where, how strong, when, how often. */
export const REPORT_CONTENT_FLAGS =
  ContentSelectorBit.ANTENNA_ID |
  ContentSelectorBit.PEAK_RSSI |
  ContentSelectorBit.FIRST_SEEN_TIMESTAMP |
  ContentSelectorBit.LAST_SEEN_TIMESTAMP |
  ContentSelectorBit.TAG_SEEN_COUNT;

export interface LlrpMessage {
  type: number;
  id: number;
  body: Uint8Array;
}

/** A tag read as decoded from one TagReportData. */
export interface TagRead {
  /** Upper-case hex of the EPC bytes, from EPC-96 or EPCData. */
  epc: string;
  antenna: number;
  peakRssiDbm: number;
  tagSeenCount: number;
  /** LastSeenTimestampUTC, microseconds since the Unix epoch. */
  lastSeenUtcUs: bigint | null;
}

export interface RoAccessReport {
  reads: TagRead[];
  /** TagReportData that could not be decoded or lacked a required field. */
  skipped: number;
}

/** An LLRPStatus parameter: the reader's verdict on a request. */
export interface StatusParam {
  code: number;
  description: string;
}

/** Thrown when the byte stream is not LLRP; the connection cannot be trusted after it. */
export class LlrpFrameError extends Error {
  override name = "LlrpFrameError";
}

// ---------------------------------------------------------------- writing

function u8(n: number): Uint8Array {
  return Uint8Array.of(n & 0xff);
}

function u16(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n);
  return b;
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function u64(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n);
  return b;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A TLV parameter around already-encoded fields and sub-parameters. */
export function tlv(type: number, ...parts: Uint8Array[]): Uint8Array {
  const value = concat(parts);
  return concat([u16(type & TYPE_BITS_MASK), u16(TLV_HEADER_BYTES + value.length), value]);
}

/** A TV parameter; the caller supplies a value of the type's fixed length. */
function tv(type: number, value: Uint8Array): Uint8Array {
  return concat([u8(TV_FLAG | type), value]);
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new RangeError(`not an even-length hex string: ${hex}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s.toUpperCase();
}

/** A whole LLRP message: header plus body. */
export function encodeMessage(type: number, id: number, body: Uint8Array): Uint8Array {
  const header = new Uint8Array(MESSAGE_HEADER_BYTES);
  const view = new DataView(header.buffer);
  view.setUint16(0, (LLRP_VERSION << VERSION_SHIFT) | (type & TYPE_BITS_MASK));
  view.setUint32(2, MESSAGE_HEADER_BYTES + body.length);
  view.setUint32(6, id >>> 0);
  return concat([header, body]);
}

// ----------------------------------------------------------- framing

/**
 * Turns TCP chunks into whole LLRP messages. TCP is a byte stream: one
 * message can arrive across several chunks and several messages can arrive
 * in one, so the reader buffers until the declared length is in hand.
 */
export class FrameReader {
  private buffer: Uint8Array = new Uint8Array(0);

  /**
   * Adds a chunk and returns every message it completes. Throws
   * LlrpFrameError on a declared length that cannot be LLRP; the caller must
   * drop the connection, since the stream has lost its framing.
   */
  push(chunk: Uint8Array): LlrpMessage[] {
    this.buffer = this.buffer.length === 0 ? chunk.slice() : concat([this.buffer, chunk]);
    const messages: LlrpMessage[] = [];
    let at = 0;
    while (this.buffer.length - at >= MESSAGE_HEADER_BYTES) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + at, MESSAGE_HEADER_BYTES);
      const length = view.getUint32(2);
      if (length < MESSAGE_HEADER_BYTES || length > MAX_MESSAGE_BYTES) {
        throw new LlrpFrameError(`declared message length ${length} is outside ${MESSAGE_HEADER_BYTES}..${MAX_MESSAGE_BYTES}`);
      }
      if (this.buffer.length - at < length) break;
      messages.push({
        type: view.getUint16(0) & TYPE_BITS_MASK,
        id: view.getUint32(6),
        body: this.buffer.slice(at + MESSAGE_HEADER_BYTES, at + length),
      });
      at += length;
    }
    this.buffer = this.buffer.slice(at);
    return messages;
  }

  /** Bytes held back waiting for the rest of a message. */
  get pending(): number {
    return this.buffer.length;
  }
}

// ------------------------------------------------- reading parameters

/** One parameter found while walking a parameter list. */
type Param =
  | { kind: "tlv"; type: number; value: Uint8Array }
  | { kind: "tv"; type: number; value: Uint8Array };

/** The outcome of walking a parameter list: what was read and whether it ended cleanly. */
interface ParamWalk {
  params: Param[];
  /** False when a TV type was unknown or a length ran past the end. */
  complete: boolean;
}

/**
 * Splits a parameter list. TLVs are taken by their declared length whatever
 * their type (that is how custom and unknown parameters are skipped); TVs
 * only if their type's length is known. It stops at the first thing it
 * cannot step over and says so, rather than guessing at a boundary.
 */
function walkParams(data: Uint8Array): ParamWalk {
  const params: Param[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  while (at < data.length) {
    const first = data[at];
    if (first === undefined) break;
    if (first & TV_FLAG) {
      const type = first & TV_TYPE_MASK;
      const size = TV_VALUE_BYTES[type];
      if (size === undefined || at + TV_HEADER_BYTES + size > data.length) return { params, complete: false };
      params.push({ kind: "tv", type, value: data.subarray(at + TV_HEADER_BYTES, at + TV_HEADER_BYTES + size) });
      at += TV_HEADER_BYTES + size;
      continue;
    }
    if (at + TLV_HEADER_BYTES > data.length) return { params, complete: false };
    const type = view.getUint16(at) & TYPE_BITS_MASK;
    const length = view.getUint16(at + 2);
    if (length < TLV_HEADER_BYTES || at + length > data.length) return { params, complete: false };
    params.push({ kind: "tlv", type, value: data.subarray(at + TLV_HEADER_BYTES, at + length) });
    at += length;
  }
  return { params, complete: true };
}

function viewOf(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

function findTlv(params: readonly Param[], type: number): Uint8Array | null {
  for (const p of params) if (p.kind === "tlv" && p.type === type) return p.value;
  return null;
}

/** The hex EPC from an EPCData value: u16 bit count, then the bits, byte-padded. */
function decodeEpcData(value: Uint8Array): string | null {
  if (value.length < EPC_LENGTH_FIELD_BYTES) return null;
  const bits = viewOf(value).getUint16(0);
  const bytes = Math.ceil(bits / BITS_PER_BYTE);
  if (bits === 0 || EPC_LENGTH_FIELD_BYTES + bytes > value.length) return null;
  return bytesToHex(value.subarray(EPC_LENGTH_FIELD_BYTES, EPC_LENGTH_FIELD_BYTES + bytes));
}

/**
 * One TagReportData to a TagRead, or null when it must be skipped: it held
 * something undecodable, or lacked the EPC, AntennaID or PeakRSSI. A missing
 * field is never defaulted, because downstream an invented RSSI or antenna
 * is indistinguishable from a measurement.
 */
function decodeTagReportData(value: Uint8Array): TagRead | null {
  const walk = walkParams(value);
  if (!walk.complete) return null;
  let epc: string | null = null;
  let antenna: number | null = null;
  let peakRssiDbm: number | null = null;
  let tagSeenCount: number | null = null;
  let lastSeenUtcUs: bigint | null = null;
  for (const p of walk.params) {
    if (p.kind === "tlv") {
      if (p.type === ParamType.EPC_DATA) epc = decodeEpcData(p.value);
      continue;
    }
    const v = viewOf(p.value);
    switch (p.type) {
      case TvType.EPC_96: epc = bytesToHex(p.value); break;
      case TvType.ANTENNA_ID: antenna = v.getUint16(0); break;
      case TvType.PEAK_RSSI: peakRssiDbm = v.getInt8(0); break;
      case TvType.TAG_SEEN_COUNT: tagSeenCount = v.getUint16(0); break;
      case TvType.LAST_SEEN_TIMESTAMP_UTC: lastSeenUtcUs = v.getBigUint64(0); break;
      default: break;
    }
  }
  if (epc === null || antenna === null || peakRssiDbm === null) return null;
  return { epc, antenna, peakRssiDbm, tagSeenCount: tagSeenCount ?? 1, lastSeenUtcUs };
}

/**
 * An RO_ACCESS_REPORT body to its tag reads. Non-tag parameters (custom,
 * RF survey) are ignored; every TagReportData that cannot become a read is
 * counted in `skipped`. Never throws: a garbage report is data, not a crash.
 */
export function decodeRoAccessReport(body: Uint8Array): RoAccessReport {
  const walk = walkParams(body);
  const reads: TagRead[] = [];
  let skipped = 0;
  for (const p of walk.params) {
    if (p.kind !== "tlv" || p.type !== ParamType.TAG_REPORT_DATA) continue;
    const read = decodeTagReportData(p.value);
    if (read) reads.push(read);
    else skipped++;
  }
  if (!walk.complete) skipped++;
  return { reads, skipped };
}

/** The LLRPStatus in a response or ERROR_MESSAGE body, or null if it has none. */
export function decodeLlrpStatus(body: Uint8Array): StatusParam | null {
  const value = findTlv(walkParams(body).params, ParamType.LLRP_STATUS);
  if (!value || value.length < STATUS_FIXED_BYTES) return null;
  const v = viewOf(value);
  const code = v.getUint16(0);
  const length = Math.min(v.getUint16(2), value.length - STATUS_FIXED_BYTES);
  return { code, description: new TextDecoder().decode(value.subarray(STATUS_FIXED_BYTES, STATUS_FIXED_BYTES + length)) };
}

/**
 * The ConnectionAttemptEvent status in a READER_EVENT_NOTIFICATION body, or
 * null when the notification is about something else.
 */
export function decodeConnectionAttempt(body: Uint8Array): number | null {
  const data = findTlv(walkParams(body).params, ParamType.READER_EVENT_NOTIFICATION_DATA);
  if (!data) return null;
  const event = findTlv(walkParams(data).params, ParamType.CONNECTION_ATTEMPT_EVENT);
  if (!event || event.length < U16_BYTES) return null;
  return viewOf(event).getUint16(0);
}

// ------------------------------------------------ client requests

/** A body that is just a ROSpecID (DELETE/ENABLE/DISABLE/START/STOP_ROSPEC). */
function rospecIdBody(rospecId: number): Uint8Array {
  return u32(rospecId);
}

export const buildDeleteRospec = (rospecId: number): Uint8Array => rospecIdBody(rospecId);
export const buildEnableRospec = (rospecId: number): Uint8Array => rospecIdBody(rospecId);
export const buildDisableRospec = (rospecId: number): Uint8Array => rospecIdBody(rospecId);
export const buildStartRospec = (rospecId: number): Uint8Array => rospecIdBody(rospecId);
export const buildStopRospec = (rospecId: number): Uint8Array => rospecIdBody(rospecId);
/** KEEPALIVE_ACK and CLOSE_CONNECTION carry no body; the header is the message. */
export const buildKeepaliveAck = (): Uint8Array => new Uint8Array(0);
export const buildCloseConnection = (): Uint8Array => new Uint8Array(0);

/**
 * SET_READER_CONFIG asking for a KEEPALIVE every `intervalMs`. The keepalive
 * is what lets the client notice a dead link (a pulled cable sends no FIN),
 * so it is the one setting the client always makes.
 */
export function buildSetReaderConfigKeepalive(intervalMs: number): Uint8Array {
  return concat([
    u8(RESET_TO_FACTORY_DEFAULTS_NO),
    tlv(ParamType.KEEPALIVE_SPEC, u8(KEEPALIVE_TRIGGER_PERIODIC), u32(intervalMs)),
  ]);
}

/**
 * ADD_ROSPEC for continuous inventory: start at once, never stop on its own,
 * Gen2 on the given antennas, and a report after every tag carrying the
 * antenna, peak RSSI, first/last seen time and seen count.
 * `antennas` empty or [0] means every antenna.
 */
export function buildAddRospec(rospecId: number, antennas: readonly number[]): Uint8Array {
  const ids = antennas.length === 0 ? [ALL_ANTENNAS] : antennas;
  const boundary = tlv(
    ParamType.RO_BOUNDARY_SPEC,
    tlv(ParamType.RO_SPEC_START_TRIGGER, u8(START_TRIGGER_IMMEDIATE)),
    tlv(ParamType.RO_SPEC_STOP_TRIGGER, u8(STOP_TRIGGER_NULL), u32(NO_DURATION)),
  );
  const aiSpec = tlv(
    ParamType.AI_SPEC,
    u16(ids.length),
    ...ids.map((id) => u16(id)),
    tlv(ParamType.AI_SPEC_STOP_TRIGGER, u8(AISPEC_STOP_TRIGGER_NULL), u32(NO_DURATION)),
    tlv(ParamType.INVENTORY_PARAMETER_SPEC, u16(INVENTORY_PARAMETER_SPEC_ID), u8(PROTOCOL_EPC_C1G2)),
  );
  const report = tlv(
    ParamType.RO_REPORT_SPEC,
    u8(REPORT_TRIGGER_N_TAGS_OR_END_OF_AISPEC),
    u16(REPORT_EVERY_N_TAGS),
    tlv(ParamType.TAG_REPORT_CONTENT_SELECTOR, u16(REPORT_CONTENT_FLAGS)),
  );
  return tlv(
    ParamType.RO_SPEC,
    u32(rospecId), u8(ROSPEC_PRIORITY), u8(ROSPEC_STATE_DISABLED),
    boundary, aiSpec, report,
  );
}

// -------------------------------------- reader side (simulator, tests)

/** What a reader decodes out of an ADD_ROSPEC, enough to check the client asked for the right thing. */
export interface AddRospecSummary {
  rospecId: number;
  antennas: number[];
  startTrigger: number;
  stopTrigger: number;
  protocolId: number;
  reportTrigger: number;
  reportN: number;
  contentFlags: number;
}

/** Decodes the ADD_ROSPEC this module builds; null if any required part is missing. */
export function decodeAddRospec(body: Uint8Array): AddRospecSummary | null {
  const rospec = findTlv(walkParams(body).params, ParamType.RO_SPEC);
  if (!rospec || rospec.length < ROSPEC_FIXED_BYTES) return null;
  const rospecId = viewOf(rospec).getUint32(0);
  const inner = walkParams(rospec.subarray(ROSPEC_FIXED_BYTES)).params;

  const boundary = findTlv(inner, ParamType.RO_BOUNDARY_SPEC);
  const boundaryParams = boundary ? walkParams(boundary).params : [];
  const start = findTlv(boundaryParams, ParamType.RO_SPEC_START_TRIGGER);
  const stop = findTlv(boundaryParams, ParamType.RO_SPEC_STOP_TRIGGER);

  const ai = findTlv(inner, ParamType.AI_SPEC);
  if (!ai || ai.length < U16_BYTES) return null;
  const count = viewOf(ai).getUint16(0);
  const antennaEnd = U16_BYTES + count * U16_BYTES;
  if (ai.length < antennaEnd) return null;
  const antennas = Array.from({ length: count }, (_, i) => viewOf(ai).getUint16(U16_BYTES + i * U16_BYTES));
  const ips = findTlv(walkParams(ai.subarray(antennaEnd)).params, ParamType.INVENTORY_PARAMETER_SPEC);

  const report = findTlv(inner, ParamType.RO_REPORT_SPEC);
  if (!start || !stop || !ips || ips.length < INVENTORY_PARAMETER_SPEC_FIXED_BYTES) return null;
  if (!report || report.length < RO_REPORT_SPEC_FIXED_BYTES) return null;
  const selector = findTlv(walkParams(report.subarray(RO_REPORT_SPEC_FIXED_BYTES)).params, ParamType.TAG_REPORT_CONTENT_SELECTOR);
  if (!selector || selector.length < U16_BYTES || start.length < 1 || stop.length < 1) return null;

  return {
    rospecId,
    antennas,
    startTrigger: start[0] ?? -1,
    stopTrigger: stop[0] ?? -1,
    protocolId: viewOf(ips).getUint8(2),
    reportTrigger: viewOf(report).getUint8(0),
    reportN: viewOf(report).getUint16(1),
    contentFlags: viewOf(selector).getUint16(0),
  };
}

/** The keepalive interval in a SET_READER_CONFIG body, or null if it sets none. */
export function decodeKeepaliveInterval(body: Uint8Array): number | null {
  const spec = findTlv(walkParams(body.subarray(RESET_FLAG_BYTES)).params, ParamType.KEEPALIVE_SPEC);
  if (!spec || spec.length < KEEPALIVE_SPEC_BYTES) return null;
  const v = viewOf(spec);
  return v.getUint8(0) === KEEPALIVE_TRIGGER_PERIODIC ? v.getUint32(1) : null;
}

/** The ROSpecID of a DELETE/ENABLE/DISABLE/START/STOP_ROSPEC body, or null if short. */
export function decodeRospecId(body: Uint8Array): number | null {
  return body.length < U32_BYTES ? null : viewOf(body).getUint32(0);
}

/** A response body: an LLRPStatus with the given code and description. */
export function buildStatusBody(code: number, description = ""): Uint8Array {
  const text = new TextEncoder().encode(description);
  return tlv(ParamType.LLRP_STATUS, u16(code), u16(text.length), text);
}

/** A READER_EVENT_NOTIFICATION body announcing a connection attempt's outcome. */
export function buildConnectionAttemptNotification(status: number, utcUs: bigint): Uint8Array {
  return tlv(
    ParamType.READER_EVENT_NOTIFICATION_DATA,
    tlv(ParamType.UTC_TIMESTAMP, u64(utcUs)),
    tlv(ParamType.CONNECTION_ATTEMPT_EVENT, u16(status)),
  );
}

/** One tag for buildRoAccessReport. Omitted optional fields are left off the wire. */
export interface TagReportInput {
  epc: string;
  antenna?: number;
  peakRssiDbm?: number;
  tagSeenCount?: number;
  firstSeenUtcUs?: bigint;
  lastSeenUtcUs?: bigint;
}

/**
 * One TagReportData. A 96-bit EPC goes as the compact EPC-96 TV, anything
 * else as EPCData, which is what a reader does.
 */
export function buildTagReportData(tag: TagReportInput): Uint8Array {
  const epc = hexToBytes(tag.epc);
  const parts: Uint8Array[] = [
    epc.length === EPC96_BYTES
      ? tv(TvType.EPC_96, epc)
      : tlv(ParamType.EPC_DATA, u16(epc.length * BITS_PER_BYTE), epc),
  ];
  if (tag.antenna !== undefined) parts.push(tv(TvType.ANTENNA_ID, u16(tag.antenna)));
  if (tag.peakRssiDbm !== undefined) parts.push(tv(TvType.PEAK_RSSI, u8(tag.peakRssiDbm)));
  if (tag.firstSeenUtcUs !== undefined) parts.push(tv(TvType.FIRST_SEEN_TIMESTAMP_UTC, u64(tag.firstSeenUtcUs)));
  if (tag.lastSeenUtcUs !== undefined) parts.push(tv(TvType.LAST_SEEN_TIMESTAMP_UTC, u64(tag.lastSeenUtcUs)));
  if (tag.tagSeenCount !== undefined) parts.push(tv(TvType.TAG_SEEN_COUNT, u16(tag.tagSeenCount)));
  return tlv(ParamType.TAG_REPORT_DATA, ...parts);
}

/** An RO_ACCESS_REPORT body with one TagReportData per tag. */
export function buildRoAccessReport(tags: readonly TagReportInput[]): Uint8Array {
  return concat(tags.map(buildTagReportData));
}
