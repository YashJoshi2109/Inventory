/**
 * Live fixed-reader input: one LLRP connection to an Impinj R700, kept up
 * for as long as the program runs, reporting tag reads in batches.
 *
 * The reader's state is reported, never assumed. It is "online" only after
 * the reader has accepted our ROSpec and started it, and it drops to
 * "offline" with a reason on anything that means reads may no longer arrive:
 * a socket error or close, a request the reader does not answer in time, a
 * request it refuses, or a silent link (no keepalive and no report for three
 * keepalive periods - a pulled cable sends no FIN, so only silence shows it).
 * The UI shows that state as-is, so it never looks alive when it is not.
 *
 * Behaviour follows the Python reference reader_ledger/llrp_live.py: a read
 * missing its EPC, antenna or peak RSSI is skipped and counted, never filled
 * in, and a consumer or decoding failure never takes the connection down.
 */
import { createConnection, type Socket } from "node:net";
import { looksLikeEpc } from "../../../ledger/core/epc.ts";
import {
  ALL_ROSPECS, ConnectionAttemptStatus, FrameReader, MessageType, RESPONSE_TYPE, StatusCode,
  buildAddRospec, buildCloseConnection, buildDeleteRospec, buildDisableRospec, buildEnableRospec,
  buildKeepaliveAck, buildSetReaderConfigKeepalive, buildStartRospec,
  decodeConnectionAttempt, decodeLlrpStatus, decodeRoAccessReport, encodeMessage,
  type LlrpMessage, type TagRead,
} from "./codec.ts";

/** IANA-registered LLRP port, the R700's default. */
export const DEFAULT_LLRP_PORT = 5084;
/** Fixed delay between connection attempts; a reader rebooting takes about a minute anyway. */
export const DEFAULT_RECONNECT_MS = 5_000;
/** How long one request (or the reader's greeting) may go unanswered before the link is declared dead. */
export const DEFAULT_RESPONSE_TIMEOUT_MS = 10_000;
/** How often the reader is asked to send KEEPALIVE. */
export const DEFAULT_KEEPALIVE_MS = 5_000;
/** Keepalive periods of total silence after which the link is declared dead. */
export const DEAD_LINK_KEEPALIVES = 3;
/**
 * Upper bound per step while stopping: stop() is called on quit, and a dead
 * reader must not hold the program open for several full response timeouts.
 */
export const STOP_STEP_TIMEOUT_MS = 2_000;
/** The one ROSpec this client owns on the reader. */
export const ROSPEC_ID = 1;
/** Message ids are u32 and wrap; 0 is avoided so an id is never falsy. */
const MAX_MESSAGE_ID = 0xffff_ffff;
const MICROSECONDS_PER_MILLISECOND = 1000n;

export const REASON_NO_HOST = "no llrp_host configured";
export const REASON_NOT_STARTED = "not started";
export const REASON_STOPPED = "stopped";
export const REASON_CONNECTION_LOST = "connection to reader lost";

/** Why a refused ConnectionAttemptEvent was refused, in words for the UI. */
const CONNECTION_REFUSALS: Readonly<Record<number, string>> = {
  [ConnectionAttemptStatus.READER_INITIATED_EXISTS]: "the reader already has a reader-initiated connection",
  [ConnectionAttemptStatus.CLIENT_INITIATED_EXISTS]: "another client is connected",
  [ConnectionAttemptStatus.OTHER_FAILURE]: "the reader refused the connection",
  [ConnectionAttemptStatus.ANOTHER_CONNECTION_ATTEMPTED]: "another connection was attempted",
};

const MESSAGE_NAMES: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(MessageType).map(([name, type]) => [type, name]),
);

function messageName(type: number): string {
  return MESSAGE_NAMES[type] ?? `message type ${type}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One tag read as the ledger consumes it (the same shape as the Python reader's reads). */
export interface LiveRead {
  epc: string;
  /** Antenna port as a string, the way the ledger keys zones. */
  antenna: string;
  /** Peak RSSI in dBm. */
  rssi: number;
  count: number;
  readerId: string;
  /** The reader's LastSeenTimestampUTC in ms since the epoch, or null if it sent none. */
  tsMs: number | null;
}

export interface LlrpStatus {
  state: "offline" | "connecting" | "online";
  reason: string;
  /** RO_ACCESS_REPORTs received since construction. */
  reports: number;
  /** Reads delivered to onReads since construction. */
  reads: number;
  /** TagReportData that were dropped (undecodable, incomplete, or not an SGTIN-96-sized EPC). */
  skipped: number;
  lastReportMs: number | null;
  connectedAtMs: number | null;
}

export interface LlrpReaderOptions {
  host: string;
  port?: number;
  readerId: string;
  /** Antenna ports to inventory; empty or [0] means all of them. */
  antennas?: number[];
  onReads: (reads: LiveRead[]) => void;
  /** Called on every status change, including counter changes after a report. */
  onStatus?: (status: LlrpStatus) => void;
  /** Opens the TCP connection; injectable for tests. */
  connect?: (host: string, port: number) => Socket;
  /** Wall clock in ms; injectable for tests. */
  now?: () => number;
  reconnectMs?: number;
  responseTimeoutMs?: number;
  keepaliveMs?: number;
}

/** A request waiting for its response. */
interface Pending {
  expect: number;
  resolve: (body: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Everything that belongs to one TCP connection. Callbacks capture their
 * session and do nothing once it is no longer current, so a late event from
 * a dead socket can never touch the next connection's state.
 */
interface Session {
  socket: Socket;
  frames: FrameReader;
  pending: Map<number, Pending>;
  greeting: { resolve: (status: number) => void; reject: (err: Error) => void } | null;
  deadLinkTimer: ReturnType<typeof setTimeout> | null;
}

function defaultConnect(host: string, port: number): Socket {
  return createConnection({ host, port });
}

export class LlrpReader {
  readonly host: string;
  readonly port: number;
  private readonly readerId: string;
  private readonly antennas: number[];
  private readonly onReads: (reads: LiveRead[]) => void;
  private readonly onStatus: ((status: LlrpStatus) => void) | undefined;
  private readonly connectFn: (host: string, port: number) => Socket;
  private readonly now: () => number;
  private readonly reconnectMs: number;
  private readonly responseTimeoutMs: number;
  private readonly keepaliveMs: number;

  private current: LlrpStatus;
  private session: Session | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private lastMessageId = 0;

  constructor(opts: LlrpReaderOptions) {
    this.host = opts.host.trim();
    this.port = opts.port ?? DEFAULT_LLRP_PORT;
    this.readerId = opts.readerId;
    this.antennas = opts.antennas ?? [];
    this.onReads = opts.onReads;
    this.onStatus = opts.onStatus;
    this.connectFn = opts.connect ?? defaultConnect;
    this.now = opts.now ?? Date.now;
    this.reconnectMs = opts.reconnectMs ?? DEFAULT_RECONNECT_MS;
    this.responseTimeoutMs = opts.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
    this.keepaliveMs = opts.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.current = {
      state: "offline",
      reason: this.host ? REASON_NOT_STARTED : REASON_NO_HOST,
      reports: 0, reads: 0, skipped: 0, lastReportMs: null, connectedAtMs: null,
    };
  }

  /** A snapshot of the connection state and counters. */
  status(): LlrpStatus {
    return { ...this.current };
  }

  /** Starts connecting, and keeps reconnecting until stop(). A no-op while running. */
  start(): void {
    if (!this.host) {
      this.setState("offline", REASON_NO_HOST);
      return;
    }
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  /**
   * Leaves the reader clean and closes the connection: DISABLE_ROSPEC and
   * DELETE_ROSPEC if our ROSpec is running, then CLOSE_CONNECTION. Each step
   * is best-effort with a short timeout - the reader may already be gone, and
   * the next connect deletes every ROSpec anyway. No reconnect follows.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const session = this.session;
    if (!session) {
      this.setState("offline", REASON_STOPPED);
      return;
    }
    const timeoutMs = Math.min(this.responseTimeoutMs, STOP_STEP_TIMEOUT_MS);
    if (this.current.state === "online") {
      await this.bestEffort(session, MessageType.DISABLE_ROSPEC, buildDisableRospec(ROSPEC_ID), timeoutMs);
      await this.bestEffort(session, MessageType.DELETE_ROSPEC, buildDeleteRospec(ROSPEC_ID), timeoutMs);
    }
    if (session.socket.readyState === "open") {
      await this.bestEffort(session, MessageType.CLOSE_CONNECTION, buildCloseConnection(), timeoutMs);
    }
    this.endSession(session, REASON_STOPPED);
  }

  // ------------------------------------------------------------ connection

  private connect(): void {
    this.reconnectTimer = null;
    if (this.stopped) return;
    this.setState("connecting", `connecting to ${this.host}:${this.port}`);
    let socket: Socket;
    try {
      socket = this.connectFn(this.host, this.port);
    } catch (err) {
      this.setState("offline", `reader unreachable at ${this.host}:${this.port}: ${errorText(err)}`);
      this.scheduleReconnect();
      return;
    }
    const session: Session = {
      socket, frames: new FrameReader(), pending: new Map(), greeting: null, deadLinkTimer: null,
    };
    this.session = session;
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.onData(session, chunk));
    socket.on("error", (err: Error) => {
      const where = this.current.state === "online" ? REASON_CONNECTION_LOST : `reader unreachable at ${this.host}:${this.port}`;
      this.endSession(session, `${where}: ${err.message}`);
    });
    socket.on("close", () => this.endSession(session, REASON_CONNECTION_LOST));
    this.handshake(session).catch((err: unknown) => this.endSession(session, errorText(err)));
  }

  /**
   * The setup every connection runs, in order, each step waiting for the
   * reader's answer: the reader's greeting must accept us; then keepalives
   * on, every old ROSpec deleted (a crashed previous run may have left one
   * running and holding the antennas), ours added, enabled and started.
   */
  private async handshake(session: Session): Promise<void> {
    const status = await this.awaitGreeting(session);
    if (status !== ConnectionAttemptStatus.SUCCESS) {
      throw new Error(`reader refused the connection: ${CONNECTION_REFUSALS[status] ?? `status ${status}`}`);
    }
    const steps: ReadonlyArray<readonly [number, Uint8Array]> = [
      [MessageType.SET_READER_CONFIG, buildSetReaderConfigKeepalive(this.keepaliveMs)],
      [MessageType.DELETE_ROSPEC, buildDeleteRospec(ALL_ROSPECS)],
      [MessageType.ADD_ROSPEC, buildAddRospec(ROSPEC_ID, this.antennas)],
      [MessageType.ENABLE_ROSPEC, buildEnableRospec(ROSPEC_ID)],
      [MessageType.START_ROSPEC, buildStartRospec(ROSPEC_ID)],
    ];
    for (const [type, body] of steps) {
      if (this.stopped) throw new Error(REASON_STOPPED);
      await this.request(session, type, body, this.responseTimeoutMs);
    }
    if (this.session !== session || this.stopped) return;
    this.current.connectedAtMs = this.now();
    this.setState("online", `connected to ${this.host}:${this.port}`);
    this.armDeadLink(session);
  }

  /** Resolves with the ConnectionAttemptEvent status the reader greets a new client with. */
  private awaitGreeting(session: Session): Promise<number> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no answer from reader at ${this.host}:${this.port} within ${this.responseTimeoutMs} ms`)),
        this.responseTimeoutMs,
      );
      session.greeting = {
        resolve: (status) => { clearTimeout(timer); session.greeting = null; resolve(status); },
        reject: (err) => { clearTimeout(timer); session.greeting = null; reject(err); },
      };
    });
  }

  /** Sends a request and resolves once its response carries LLRPStatus success. */
  private request(session: Session, type: number, body: Uint8Array, timeoutMs: number): Promise<void> {
    const expect = RESPONSE_TYPE[type];
    if (expect === undefined) return Promise.reject(new Error(`${messageName(type)} has no response type`));
    const id = this.nextMessageId();
    const name = messageName(type);
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`no ${name} response from reader within ${timeoutMs} ms`));
      }, timeoutMs);
      session.pending.set(id, { expect, resolve, reject, timer });
      session.socket.write(encodeMessage(type, id, body));
    }).then((response) => {
      const status = decodeLlrpStatus(response);
      if (!status) throw new Error(`${name} response carried no LLRPStatus`);
      if (status.code !== StatusCode.SUCCESS) {
        throw new Error(`${name} failed: ${status.description || `status ${status.code}`}`);
      }
    });
  }

  /**
   * A request whose failure is acceptable: used only while stopping, where
   * the outcome changes nothing (the socket is closed right after either
   * way), so the error is deliberately dropped.
   */
  private async bestEffort(session: Session, type: number, body: Uint8Array, timeoutMs: number): Promise<void> {
    if (this.session !== session) return;
    try {
      await this.request(session, type, body, timeoutMs);
    } catch {
      return;
    }
  }

  private nextMessageId(): number {
    this.lastMessageId = (this.lastMessageId % MAX_MESSAGE_ID) + 1;
    return this.lastMessageId;
  }

  /**
   * Tears a session down once: every waiter rejected, timers cleared, socket
   * destroyed, state offline with the reason, and a reconnect scheduled
   * unless stop() was called. Later calls for the same session do nothing.
   */
  private endSession(session: Session, reason: string): void {
    if (this.session !== session) return;
    this.session = null;
    if (session.deadLinkTimer) clearTimeout(session.deadLinkTimer);
    const err = new Error(reason);
    session.greeting?.reject(err);
    for (const p of session.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    session.pending.clear();
    session.socket.destroy();
    this.current.connectedAtMs = null;
    if (this.stopped) {
      this.setState("offline", REASON_STOPPED);
      return;
    }
    this.setState("offline", `${reason} (retrying in ${this.reconnectMs} ms)`);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectMs);
  }

  /** (Re)starts the silence countdown; any message from the reader proves the link is alive. */
  private armDeadLink(session: Session): void {
    if (session.deadLinkTimer) clearTimeout(session.deadLinkTimer);
    const limitMs = this.keepaliveMs * DEAD_LINK_KEEPALIVES;
    session.deadLinkTimer = setTimeout(
      () => this.endSession(session, `no keepalive or report from reader for ${limitMs} ms`),
      limitMs,
    );
  }

  // ------------------------------------------------------------ inbound

  /** Socket data. Never throws: a malformed stream ends the session instead. */
  private onData(session: Session, chunk: Buffer): void {
    if (this.session !== session) return;
    let messages: LlrpMessage[];
    try {
      messages = session.frames.push(chunk);
    } catch (err) {
      this.endSession(session, `reader sent a malformed message: ${errorText(err)}`);
      return;
    }
    for (const message of messages) {
      if (this.session !== session) return;
      if (this.current.state === "online") this.armDeadLink(session);
      this.dispatch(session, message);
    }
  }

  private dispatch(session: Session, message: LlrpMessage): void {
    switch (message.type) {
      case MessageType.KEEPALIVE:
        session.socket.write(encodeMessage(MessageType.KEEPALIVE_ACK, message.id, buildKeepaliveAck()));
        return;
      case MessageType.READER_EVENT_NOTIFICATION: {
        const status = decodeConnectionAttempt(message.body);
        if (status !== null) session.greeting?.resolve(status);
        return;
      }
      case MessageType.RO_ACCESS_REPORT:
        this.onReport(message.body);
        return;
      case MessageType.ERROR_MESSAGE:
        this.onErrorMessage(session, message);
        return;
      default:
        this.onResponse(session, message);
    }
  }

  /** A response settles the request with the same message id; anything else unsolicited is ignored. */
  private onResponse(session: Session, message: LlrpMessage): void {
    const pending = session.pending.get(message.id);
    if (!pending) return;
    session.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (pending.expect === message.type) pending.resolve(message.body);
    else pending.reject(new Error(`reader answered with ${messageName(message.type)}, expected ${messageName(pending.expect)}`));
  }

  /**
   * ERROR_MESSAGE is the reader saying it could not process one of our
   * messages; it carries that message's id. If a request is waiting on it,
   * the request fails with the reader's text. Otherwise it concerns a
   * message nothing waits on (a KEEPALIVE_ACK), which does not affect reads.
   */
  private onErrorMessage(session: Session, message: LlrpMessage): void {
    const status = decodeLlrpStatus(message.body);
    const text = status ? status.description || `status ${status.code}` : "unreadable ERROR_MESSAGE";
    const pending = session.pending.get(message.id);
    if (!pending) {
      console.warn(`llrp: reader ${this.readerId} reported an error: ${text}`);
      return;
    }
    session.pending.delete(message.id);
    clearTimeout(pending.timer);
    pending.reject(new Error(`reader rejected the request: ${text}`));
  }

  /** One RO_ACCESS_REPORT: decode, count, and hand every good read to onReads in one batch. */
  private onReport(body: Uint8Array): void {
    const decoded = decodeRoAccessReport(body);
    const reads: LiveRead[] = [];
    let skipped = decoded.skipped;
    for (const tag of decoded.reads) {
      if (looksLikeEpc(tag.epc)) reads.push(this.toLiveRead(tag));
      else skipped++;
    }
    this.current.reports++;
    this.current.reads += reads.length;
    this.current.skipped += skipped;
    this.current.lastReportMs = this.now();
    if (reads.length > 0) {
      try {
        this.onReads(reads);
      } catch (err) {
        console.error(`llrp: onReads failed for reader ${this.readerId}: ${errorText(err)}`);
      }
    }
    this.emitStatus();
  }

  private toLiveRead(tag: TagRead): LiveRead {
    return {
      epc: tag.epc,
      antenna: String(tag.antenna),
      rssi: tag.peakRssiDbm,
      count: Math.max(1, tag.tagSeenCount),
      readerId: this.readerId,
      tsMs: tag.lastSeenUtcUs === null ? null : Number(tag.lastSeenUtcUs / MICROSECONDS_PER_MILLISECOND),
    };
  }

  // ------------------------------------------------------------ status

  private setState(state: LlrpStatus["state"], reason: string): void {
    this.current.state = state;
    this.current.reason = reason;
    this.emitStatus();
  }

  /** onStatus is the UI's; its failure is logged and must not affect the connection. */
  private emitStatus(): void {
    if (!this.onStatus) return;
    try {
      this.onStatus(this.status());
    } catch (err) {
      console.error(`llrp: onStatus failed for reader ${this.readerId}: ${errorText(err)}`);
    }
  }
}
