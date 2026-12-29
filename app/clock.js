// Follows the HomePods' own clock (PTP, UDP 319 and 320), so that both play each sample at the same moment.
import { randomUUID } from "node:crypto";
import dgram from "node:dgram";

const [SYNC, DELAY_REQUEST, FOLLOW_UP, DELAY_ANSWER, ANNOUNCE] = [0, 1, 8, 9, 11];
const OUR_ID = Buffer.from("a1b2c3fffed4e5f6", "hex");
const KEEP = 32; // measurements
const JUMP = 20_000_000n; // ns; more than this is a different clock, not a correction

/** Now, in nanoseconds of this PC's steady clock. */
const now = () => Bun.nanoseconds();

function message(type, length, sequence) {
  const bytes = Buffer.alloc(length);
  bytes[0] = 0x10 | type;
  bytes[1] = 2;
  bytes.writeUInt16BE(length, 2);
  OUR_ID.copy(bytes, 20);
  bytes.writeUInt16BE(1, 28);
  bytes.writeUInt16BE(sequence & 0xffff, 30);
  return bytes;
}

/** Seconds and nanoseconds, plus the time the message spent on the way through other clocks. */
const timeIn = (bytes) =>
  BigInt(bytes.readUIntBE(34, 6)) * 1_000_000_000n + BigInt(bytes.readUInt32BE(40)) + (bytes.readBigInt64BE(8) >> 16n);

export class Clock {
  id = null; // of the clock both HomePods follow
  offset = null; // their time minus ours, in nanoseconds
  #sockets = {};
  #sequence = 0;
  #syncs = new Map(); // sequence -> when it arrived
  #requests = new Map(); // sequence -> when we sent it
  #forward = []; // their time minus ours, on messages to us: too small by the travel time
  #back = []; // the same on messages from us: too large by the travel time

  async start(host) {
    this.host = host;
    for (const port of [319, 320]) {
      const socket = dgram.createSocket("udp4");
      this.#sockets[port] = socket;
      socket.on("message", (bytes, from) => from.address === this.host && bytes.length >= 44 && this.#receive(bytes, now()));
      await new Promise((resolve, reject) => {
        socket.once("error", () => reject(new Error("clock_port_in_use")));
        socket.bind(port, resolve);
      });
    }
  }

  /** What a HomePod needs to know about this clock when it is set up. */
  static describe(address) {
    const peer = { Addresses: [address], ID: randomUUID().toUpperCase(), SupportsClockPortMatchingOverride: false };
    return { timingProtocol: "PTP", timingPeerInfo: peer, timingPeerList: [peer] };
  }

  /** Resolves once the HomePod's time is known. */
  async follow() {
    this.timer = setInterval(() => {
      this.#update();
      this.#ask();
    }, 250);
    this.#ask();
    for (let i = 0; i < 300; i++) {
      if (this.id && this.#forward.length > 3 && this.#back.length > 2) return this.#update();
      await Bun.sleep(20);
    }
    throw new Error("clock_not_found");
  }

  /** The HomePods' time in nanoseconds (BigInt) at `time`, a value of Bun.nanoseconds(). */
  at(time) {
    return BigInt(Math.round(time)) + this.offset;
  }

  /** Travel time of the quickest messages there and back, in ms. */
  get roundTrip() {
    const [low, high] = this.#bounds();
    return Number(high - low) / 1e6;
  }

  /** The true difference is between these. The quickest messages say most: the others waited somewhere. */
  #bounds() {
    return [
      this.#forward.reduce((best, x) => (x > best ? x : best)),
      this.#back.reduce((best, x) => (x < best ? x : best)),
    ];
  }

  #update() {
    if (!this.#forward.length || !this.#back.length) return;
    const [low, high] = this.#bounds();
    const change = (low + high) / 2n - (this.offset ?? 0n);
    if (this.offset === null || change > JUMP || change < -JUMP) this.offset = (low + high) / 2n;
    else if (high >= low) this.offset += change / 8n; // slowly, so that one odd message is not heard
  }

  #ask() {
    const sequence = this.#sequence++;
    const announce = message(ANNOUNCE, 64, sequence);
    announce.writeUInt16BE(0x0408, 6);
    announce[33] = 0xfe;
    announce[47] = 250; // a HomePod says 248, and the lower number leads
    announce.writeUInt32BE(0xf8fe436a, 48);
    announce[52] = 248;
    OUR_ID.copy(announce, 53);
    announce[63] = 0xa0;
    this.#sockets[320].send(announce, 320, this.host);
    this.#requests.set(sequence & 0xffff, now());
    this.#sockets[319].send(message(DELAY_REQUEST, 44, sequence), 319, this.host);
    for (const map of [this.#syncs, this.#requests]) while (map.size > KEEP) map.delete(map.keys().next().value);
  }

  #receive(bytes, arrived) {
    const type = bytes[0] & 15;
    const sequence = bytes.readUInt16BE(30);
    if (type === SYNC) this.#syncs.set(sequence, arrived);
    else if (type === FOLLOW_UP && this.#syncs.has(sequence)) this.#add(this.#forward, timeIn(bytes), this.#syncs.get(sequence));
    else if (type === DELAY_ANSWER && bytes.subarray(44, 52).equals(OUR_ID) && this.#requests.has(sequence)) {
      this.#add(this.#back, timeIn(bytes), this.#requests.get(sequence));
    } else if (type === ANNOUNCE) {
      const id = bytes.readBigUInt64BE(53);
      if (this.id !== null && this.id !== id) [this.#forward, this.#back] = [[], []];
      this.id = id;
    }
  }

  #add(list, theirs, ours) {
    list.push(theirs - BigInt(Math.round(ours)));
    if (list.length > KEEP) list.shift();
  }

  stop() {
    clearInterval(this.timer);
    for (const socket of Object.values(this.#sockets)) socket.close();
  }
}
