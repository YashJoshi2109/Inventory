/**
 * A fake Impinj R700: a TCP server that speaks the same LLRP subset as
 * client.ts, for the unit tests and the desktop e2e, where no reader exists.
 *
 * It behaves like the real reader where the client depends on it: it greets
 * every connection with a ConnectionAttemptEvent, refuses a second client,
 * answers each request with a response of the matching type and message id,
 * sends KEEPALIVE at the interval SET_READER_CONFIG asked for, and answers
 * unknown messages with ERROR_MESSAGE. It also decodes what it receives, so
 * tests can assert on the ADD_ROSPEC the client actually sent.
 *
 * Fault hooks: refuse the connection with a given status, fail the next
 * request of a type with an error text, or go silent on keepalives.
 */
import { createServer, type Server, type Socket } from "node:net";
import {
  ConnectionAttemptStatus, FrameReader, MessageType, RESPONSE_TYPE, StatusCode,
  buildConnectionAttemptNotification, buildRoAccessReport, buildStatusBody,
  decodeAddRospec, decodeKeepaliveInterval, decodeRospecId, encodeMessage,
  type AddRospecSummary, type LlrpMessage,
} from "./codec.ts";

/** Loopback only: the simulator is a test fixture and must never be reachable from the network. */
const LISTEN_HOST = "127.0.0.1";
const MICROSECONDS_PER_MILLISECOND = 1000n;

/** A tag to report, in the units the reader reports them. */
export interface SimulatedTag {
  epc: string;
  antenna: number;
  /** Peak RSSI in dBm (a signed byte on the wire). */
  rssi: number;
  count?: number;
  /** LastSeenTimestampUTC in ms since the epoch; the simulator's clock when omitted. */
  lastSeenMs?: number;
}

export class SimulatedR700 {
  /** Every message type received from clients, in arrival order. */
  readonly received: number[] = [];
  /** When true, no KEEPALIVE is sent, as with a reader whose link went dead. */
  dropKeepalives = false;
  /** The last ADD_ROSPEC, decoded; null until one arrives or if it was malformed. */
  addRospec: AddRospecSummary | null = null;
  /** The keepalive interval the last SET_READER_CONFIG asked for. */
  keepaliveIntervalMs: number | null = null;
  /** ROSpec ids named by START_ROSPEC, in order. */
  readonly startedRospecs: number[] = [];
  /** KEEPALIVE_ACKs that answered a KEEPALIVE we sent, by matching message id. */
  keepaliveAcks = 0;
  /** KEEPALIVEs sent. */
  keepalivesSent = 0;

  private server: Server | null = null;
  private client: Socket | null = null;
  private frames = new FrameReader();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private readonly unackedKeepalives = new Set<number>();
  private readonly failures = new Map<number, string>();
  private refusalStatus: number | null = null;
  private lastMessageId = 0;
  private readonly sockets = new Set<Socket>();

  /** Listens on 127.0.0.1; port 0 picks a free one. Resolves with the port in use. */
  start(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => this.onConnection(socket));
      server.once("error", reject);
      server.listen(port, LISTEN_HOST, () => {
        server.off("error", reject);
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("simulator is not listening on a TCP port"));
          return;
        }
        this.server = server;
        resolve(address.port);
      });
    });
  }

  /** Drops every connection and stops listening, as a reader losing power would. */
  stop(): Promise<void> {
    this.stopKeepalives();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.client = null;
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }

  /** Greets later connections with this ConnectionAttemptEvent status instead of success; null restores success. */
  rejectConnection(status: number | null): void {
    this.refusalStatus = status;
  }

  /** Makes the next response to `messageType` carry a failing LLRPStatus with `errorText`. */
  failNext(messageType: number, errorText: string): void {
    this.failures.set(messageType, errorText);
  }

  /** Whether a client currently holds the connection. */
  get connected(): boolean {
    return this.client !== null;
  }

  /** Sends one RO_ACCESS_REPORT with a TagReportData per tag to the connected client. */
  emitTags(tags: readonly SimulatedTag[]): void {
    this.sendReport(buildRoAccessReport(tags.map((t) => ({
      epc: t.epc,
      antenna: t.antenna,
      peakRssiDbm: t.rssi,
      tagSeenCount: t.count ?? 1,
      lastSeenUtcUs: BigInt(t.lastSeenMs ?? Date.now()) * MICROSECONDS_PER_MILLISECOND,
    }))));
  }

  /** Sends an RO_ACCESS_REPORT with an arbitrary body, for malformed-report tests. */
  sendReport(body: Uint8Array): void {
    this.send(MessageType.RO_ACCESS_REPORT, body);
  }

  /** Sends raw bytes to the connected client, for framing tests. */
  sendRaw(bytes: Uint8Array): void {
    this.requireClient().write(bytes);
  }

  private requireClient(): Socket {
    if (!this.client) throw new Error("no client is connected to the simulator");
    return this.client;
  }

  private send(type: number, body: Uint8Array, id = this.nextMessageId()): void {
    this.requireClient().write(encodeMessage(type, id, body));
  }

  private nextMessageId(): number {
    this.lastMessageId += 1;
    return this.lastMessageId;
  }

  private nowUs(): bigint {
    return BigInt(Date.now()) * MICROSECONDS_PER_MILLISECOND;
  }

  // ------------------------------------------------------------ connections

  /**
   * A real R700 accepts one LLRP client: a second one is told a client
   * connection already exists and is closed, and the first keeps reading.
   */
  private onConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (this.client === socket) {
        this.client = null;
        this.stopKeepalives();
      }
    });
    socket.on("error", () => socket.destroy());

    const refusal = this.client ? ConnectionAttemptStatus.CLIENT_INITIATED_EXISTS : this.refusalStatus;
    if (refusal !== null && refusal !== ConnectionAttemptStatus.SUCCESS) {
      socket.end(encodeMessage(
        MessageType.READER_EVENT_NOTIFICATION, this.nextMessageId(),
        buildConnectionAttemptNotification(refusal, this.nowUs()),
      ));
      return;
    }
    this.client = socket;
    this.frames = new FrameReader();
    this.unackedKeepalives.clear();
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
    this.send(MessageType.READER_EVENT_NOTIFICATION,
      buildConnectionAttemptNotification(ConnectionAttemptStatus.SUCCESS, this.nowUs()));
  }

  private onData(socket: Socket, chunk: Buffer): void {
    if (this.client !== socket) return;
    let messages: LlrpMessage[];
    try {
      messages = this.frames.push(chunk);
    } catch {
      // A real reader drops a client whose stream has lost its framing.
      socket.destroy();
      return;
    }
    for (const message of messages) this.onMessage(message);
  }

  private onMessage(message: LlrpMessage): void {
    this.received.push(message.type);
    switch (message.type) {
      case MessageType.KEEPALIVE_ACK:
        if (this.unackedKeepalives.delete(message.id)) this.keepaliveAcks++;
        return;
      case MessageType.SET_READER_CONFIG:
        this.keepaliveIntervalMs = decodeKeepaliveInterval(message.body);
        this.respond(message);
        this.startKeepalives();
        return;
      case MessageType.ADD_ROSPEC:
        this.addRospec = decodeAddRospec(message.body);
        if (!this.addRospec) {
          this.respond(message, StatusCode.PARAMETER_ERROR, "malformed ROSpec");
          return;
        }
        this.respond(message);
        return;
      case MessageType.START_ROSPEC: {
        const id = decodeRospecId(message.body);
        if (id !== null) this.startedRospecs.push(id);
        this.respond(message);
        return;
      }
      case MessageType.CLOSE_CONNECTION:
        this.respond(message);
        this.client?.end();
        return;
      default:
        if (RESPONSE_TYPE[message.type] !== undefined) {
          this.respond(message);
          return;
        }
        this.send(MessageType.ERROR_MESSAGE,
          buildStatusBody(StatusCode.UNSUPPORTED_MESSAGE, `unsupported message type ${message.type}`), message.id);
    }
  }

  /**
   * Answers a request with its response type and the same message id. A
   * failure queued by failNext wins over the status passed in.
   */
  private respond(request: LlrpMessage, code: number = StatusCode.SUCCESS, text = ""): void {
    const responseType = RESPONSE_TYPE[request.type];
    if (responseType === undefined) return;
    const failure = this.failures.get(request.type);
    if (failure !== undefined) this.failures.delete(request.type);
    const body = failure !== undefined
      ? buildStatusBody(StatusCode.DEVICE_ERROR, failure)
      : buildStatusBody(code, text);
    this.send(responseType, body, request.id);
  }

  private startKeepalives(): void {
    this.stopKeepalives();
    const interval = this.keepaliveIntervalMs;
    if (interval === null || interval <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.dropKeepalives || !this.client) return;
      const id = this.nextMessageId();
      this.unackedKeepalives.add(id);
      this.keepalivesSent++;
      this.send(MessageType.KEEPALIVE, new Uint8Array(0), id);
    }, interval);
  }

  private stopKeepalives(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }
}
