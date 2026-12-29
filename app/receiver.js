// One HomePod: pairing without a PIN, then an encrypted RTSP connection to set up and control the sound.
// What to tell a HomePod during setup was learned from pyatv (MIT License, Copyright (c) 2020 Pierre Ståhl).
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import { Cipher, deriveKey, srp } from "./crypto.js";
import { decode, encode } from "./plist.js";

const TIMEOUT = 6000;
const PLIST = "application/x-apple-binary-plist";
const EMPTY = Buffer.alloc(0);

function tlv(items) {
  const parts = [];
  for (const [type, value] of items) {
    for (let at = 0; at === 0 || at < value.length; at += 255) {
      const piece = value.subarray(at, at + 255);
      parts.push(Buffer.from([type, piece.length]), piece);
    }
  }
  return Buffer.concat(parts);
}

function readTlv(bytes) {
  const items = {};
  for (let at = 0; at < bytes.length; at += 2 + bytes[at + 1]) {
    items[bytes[at]] = Buffer.concat([items[bytes[at]] ?? EMPTY, bytes.subarray(at + 2, at + 2 + bytes[at + 1])]);
  }
  return items;
}

/** A TCP connection carrying RTSP or HTTP messages, encrypted once keys are set. */
class Channel {
  #raw = EMPTY;
  #plain = EMPTY;
  #ciphers = null;

  constructor(host, port, onMessage, onClose) {
    this.onMessage = onMessage;
    this.socket = net.connect({ host, port, noDelay: true });
    this.socket.on("data", (data) => {
      try {
        this.#receive(data);
      } catch (error) {
        this.socket.destroy(error);
      }
    });
    this.socket.on("error", (error) => (this.error = error));
    this.socket.on("close", () => onClose((this.lost = this.error ?? new Error("closed"))));
  }

  ready() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.socket.destroy(new Error("timeout")), TIMEOUT);
      this.socket.once("connect", () => (clearTimeout(timer), resolve()));
      this.socket.once("close", () => (clearTimeout(timer), reject(this.lost)));
    });
  }

  encryptWith(writeKey, readKey) {
    this.#ciphers = { write: new Cipher(writeKey), read: new Cipher(readKey) };
  }

  send(text, body = EMPTY) {
    const message = Buffer.concat([Buffer.from(text), body]);
    if (!this.#ciphers) return this.socket.write(message);
    const parts = [];
    for (let at = 0; at < message.length; at += 1024) {
      const piece = message.subarray(at, at + 1024);
      const length = Buffer.from([piece.length & 255, piece.length >> 8]);
      parts.push(length, this.#ciphers.write.encrypt(piece, length));
    }
    this.socket.write(Buffer.concat(parts));
  }

  #receive(data) {
    if (this.#ciphers) {
      this.#raw = Buffer.concat([this.#raw, data]);
      while (this.#raw.length >= 2) {
        const end = 2 + this.#raw.readUInt16LE(0) + 16;
        if (this.#raw.length < end) break;
        this.#plain = Buffer.concat([this.#plain, this.#ciphers.read.decrypt(this.#raw.subarray(2, end), this.#raw.subarray(0, 2))]);
        this.#raw = this.#raw.subarray(end);
      }
    } else this.#plain = Buffer.concat([this.#plain, data]);
    for (;;) {
      const split = this.#plain.indexOf("\r\n\r\n");
      if (split < 0) return;
      const [first, ...lines] = this.#plain.toString("latin1", 0, split).split("\r\n");
      const headers = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
      const end = split + 4 + Number(headers["content-length"] ?? 0);
      if (this.#plain.length < end) return;
      const body = Buffer.from(this.#plain.subarray(split + 4, end));
      this.#plain = this.#plain.subarray(end);
      this.onMessage({ first, headers, body });
    }
  }
}

export class Receiver {
  #waiting = [];
  #count = 0;
  #session = randomBytes(4).readUInt32BE();
  #closed = false;

  constructor({ name, host, port }, onLost) {
    Object.assign(this, { name, host, port, onLost });
  }

  async connect() {
    this.control = new Channel(this.host, this.port, (message) => this.#waiting.shift()?.resolve(message), (lost) => {
      this.#waiting.splice(0).forEach(({ reject }) => reject(lost));
      if (!this.#closed) this.onLost?.(lost);
    });
    await this.control.ready();
    this.localAddress = this.control.socket.localAddress;
    this.url = `rtsp://${this.localAddress}/${this.#session}`;
    await this.#pair();
  }

  /** HomeKit "transient" pairing: a fixed PIN and nothing remembered afterwards. */
  async #pair() {
    const headers = { "Content-Type": "application/octet-stream", "X-Apple-HKP": "4" };
    const step = async (items) => {
      const answer = readTlv((await this.request("POST", tlv(items), headers, "/pair-setup")).body);
      if (answer[7]) throw new Error("authentication");
      return answer;
    };
    const two = await step([[0, Buffer.from([0])], [6, Buffer.from([1])], [0x13, Buffer.from([0x10])]]);
    const { publicKey, proof, theirProof, secret } = srp("Pair-Setup", "3939", two[2], two[3]);
    const four = await step([[6, Buffer.from([3])], [3, publicKey], [4, proof]]);
    if (!theirProof.equals(four[4])) throw new Error("authentication");
    this.secret = secret;
    const key = (name) => deriveKey(secret, "Control-Salt", `Control-${name}-Encryption-Key`);
    this.control.encryptWith(key("Write"), key("Read"));
  }

  async request(method, body = EMPTY, headers = {}, url = this.url) {
    const data = body instanceof Uint8Array ? body : encode(body);
    const all = {
      CSeq: this.#count++,
      "User-Agent": "AirPlay/550.10",
      "DACP-ID": "A1B2C3D4E5F60718",
      "Active-Remote": this.#session,
      "Client-Instance": "A1B2C3D4E5F60718",
      ...(data.length && { "Content-Type": PLIST, "Content-Length": data.length }),
      ...headers,
    };
    const lines = Object.entries(all).map(([name, value]) => `${name}: ${value}\r\n`).join("");
    // A closed connection reports nothing any more, so waiting for an answer would never end.
    if (this.control.lost) throw this.control.lost;
    let timer;
    const answer = await new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      timer = setTimeout(() => this.control.socket.destroy(new Error("timeout")), TIMEOUT);
      this.control.send(`${method} ${url} RTSP/1.0\r\n${lines}\r\n`, data);
    }).finally(() => clearTimeout(timer));
    const status = Number(answer.first.split(" ")[1]);
    if (status !== 200) throw new Error(`${method} ${status}`);
    return answer;
  }

  async #setup(body) {
    return decode((await this.request("SETUP", body)).body);
  }

  /** Agrees on clock and sound format. `clock` is what the clock tells about itself; `key` encrypts the sound. */
  async setup(clock, key, controlPort) {
    const base = await this.#setup({
      deviceID: "A1:B2:C3:D4:E5:F6",
      macAddress: "A1:B2:C3:D4:E5:F6",
      sessionUUID: randomUUID().toUpperCase(),
      isMultiSelectAirPlay: true,
      groupContainsGroupLeader: false,
      model: "iPhone14,3",
      name: "PC",
      osBuildVersion: "20F66",
      osName: "iPhone OS",
      osVersion: "16.5",
      senderSupportsRelay: false,
      sourceVersion: "690.7.1",
      statsCollectionEnabled: false,
      ...clock,
    });
    this.base = base;
    this.events = new Channel(this.host, base.eventPort, ({ headers }) => {
      this.events.send(`RTSP/1.0 200 OK\r\nCSeq: ${headers.cseq ?? 0}\r\nContent-Length: 0\r\n\r\n`);
    }, () => {});
    const eventKey = (name) => deriveKey(this.secret, "Events-Salt", `Events-${name}-Encryption-Key`);
    this.events.encryptWith(eventKey("Read"), eventKey("Write"));
    await this.events.ready();
    const { streams: [stream] } = await this.#setup({
      streams: [{
        type: 0x60, // sound sent live, just before it is played
        audioFormat: 0x800, // PCM, 44.1 kHz, 16 bit, stereo
        ct: 1,
        spf: 352,
        sr: 44100,
        audioMode: "default",
        isMedia: true,
        latencyMin: 11025,
        latencyMax: 88200,
        shk: key,
        controlPort,
        supportsDynamicStreamID: false,
        streamConnectionID: this.#session,
      }],
    });
    this.stream = stream;
    this.dataPort = stream.dataPort;
    this.controlPort = stream.controlPort;
  }

  record() {
    return this.request("RECORD");
  }

  flush(sequence, time) {
    return this.request("FLUSH", EMPTY, { "RTP-Info": `seq=${sequence};rtptime=${time}` });
  }

  /** 0 to 1 */
  setVolume(volume) {
    const decibels = volume > 0 ? -30 + 30 * volume : -144;
    return this.request("SET_PARAMETER", Buffer.from(`volume: ${decibels.toFixed(3)}\r\n`), { "Content-Type": "text/parameters" });
  }

  feedback() {
    return this.request("POST", EMPTY, {}, "/feedback");
  }

  async close() {
    this.#closed = true;
    await this.request("TEARDOWN", {}).catch(() => {});
    this.events?.socket.destroy();
    this.control?.socket.destroy();
  }
}
