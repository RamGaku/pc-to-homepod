// Sends sound to several HomePods as encrypted RTP packets, on one timeline that follows their clock.
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import { Cipher } from "./crypto.js";

export const RATE = 44100;
export const FRAMES = 352; // per packet: 8 ms
const NS = 1e9 / RATE; // per sample
const KEEP = 512; // packets that can be sent again
const SPARE = 120; // ms the HomePods wait beyond the delay asked for (measured)
const RESEND_REQUEST = 0x55;

export class Stream {
  key = randomBytes(32);
  sent = 0;
  late = 0; // packets that probably arrived too late to be played
  slowest = 0; // ms between a sound and its sending, at worst
  resent = 0;
  #cipher = new Cipher(this.key);
  #kept = new Array(KEEP);
  #next = 0; // packet number
  #start = null; // our time of sample 0

  /** `delay`: seconds between a sample being heard on the PC and the HomePods playing it. */
  constructor(clock, delay) {
    this.clock = clock;
    this.delay = delay;
  }

  async open() {
    this.data = dgram.createSocket("udp4");
    this.control = dgram.createSocket("udp4");
    for (const socket of [this.data, this.control]) {
      socket.on("error", () => {});
      await new Promise((resolve) => socket.bind(0, resolve));
    }
    this.control.on("message", (bytes, from) => this.#answer(bytes, from));
    this.controlPort = this.control.address().port;
  }

  start(receivers) {
    this.receivers = receivers;
  }

  /**
   * Sends FRAMES stereo Int16 samples. `time` is when they were heard on this PC (Bun.nanoseconds()).
   * The PC's sound card sets the pace, so nothing ever has to be dropped or repeated.
   */
  push(samples, time) {
    const number = this.#next++;
    const first = number * FRAMES;
    const start = time - first * NS;
    const jumped = this.#start === null || Math.abs(start - this.#start) > 50e6;
    this.#start = jumped ? start : this.#start + (start - this.#start) * 0.01;
    if (jumped || number % 63 === 0) this.#anchor(first, number === 0);

    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = number === 0 ? 0xe0 : 0x60;
    header.writeUInt16BE(number & 0xffff, 2);
    header.writeUInt32BE(first >>> 0, 4);
    const sound = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    const nonce = this.#cipher.nonce;
    const packet = Buffer.concat([header, this.#cipher.encrypt(Buffer.from(sound).swap16(), header.subarray(4, 12)), nonce]);
    this.#kept[number % KEEP] = { number: number & 0xffff, packet };
    for (const { host, dataPort } of this.receivers) this.data.send(packet, dataPort, host);
    this.sent++;
    const age = (Bun.nanoseconds() - time) / 1e6;
    this.slowest = Math.max(this.slowest, age);
    if (age > this.delay * 1000 + SPARE) this.late++;
  }

  /** Tells the HomePods which sample to play when. */
  #anchor(sample, first) {
    const bytes = Buffer.alloc(28);
    bytes[0] = first ? 0x90 : 0x80;
    bytes[1] = 0xd7;
    bytes.writeUInt16BE(6, 2);
    bytes.writeUInt32BE((sample - Math.round(this.delay * RATE)) >>> 0, 4);
    bytes.writeBigUInt64BE(this.clock.at(this.#start + sample * NS), 8);
    bytes.writeUInt32BE(sample >>> 0, 16);
    bytes.writeBigUInt64BE(this.clock.id, 20);
    for (const { host, controlPort } of this.receivers) this.control.send(bytes, controlPort, host);
  }

  #answer(bytes, from) {
    if ((bytes[1] & 0x7f) !== RESEND_REQUEST || bytes.length < 8) return;
    const first = bytes.readUInt16BE(4);
    const count = Math.min(bytes.readUInt16BE(6), KEEP);
    for (let i = 0; i < count; i++) {
      const number = (first + i) & 0xffff;
      const kept = this.#kept.find((entry) => entry?.number === number);
      if (!kept) continue;
      this.control.send(Buffer.concat([Buffer.from([0x80, 0xd6, 0, 1]), kept.packet]), from.port, from.address);
      this.resent++;
    }
  }

  close() {
    this.data?.close();
    this.control?.close();
  }
}
