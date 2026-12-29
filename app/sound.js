// Runs in its own thread: takes the PC's sound and sends it to both HomePods.
import { randomUUID } from "node:crypto";
import { Clock } from "./clock.js";
import { findPair } from "./discovery.js";
import { Receiver } from "./receiver.js";
import { FRAMES, RATE, Stream } from "./stream.js";
import { Loopback, Player, defaultOutputId, useFineTimers, useSoundPriority } from "./windows.js";

const STEREO = FRAMES * 2;

class Session {
  #timers = [];
  #receivers = [];
  #pending = new Int16Array(0); // less than one packet, waiting for more
  #volume = null; // newest one not sent yet
  #sending = false;

  constructor(onLost) {
    this.onLost = onLost;
  }

  async start(delay, volume) {
    const pair = await findPair();
    this.clock = new Clock();
    this.stream = new Stream(this.clock, delay);
    this.#receivers = pair.map((device) => new Receiver(device, (error) => this.onLost(error)));
    await Promise.all([this.clock.start(pair[0].host), this.stream.open(), ...this.#receivers.map((r) => r.connect())]);
    const groupUUID = randomUUID().toUpperCase();
    for (const receiver of this.#receivers) {
      await receiver.setup({ ...Clock.describe(receiver.localAddress), groupUUID }, this.stream.key, this.stream.controlPort);
      await receiver.record();
    }
    await this.clock.follow();
    await this.#all((r) => r.flush(0, 0));
    await this.#all((r) => r.setVolume(volume));
    this.stream.start(this.#receivers);
    this.#listen();
    this.#timers = [
      setInterval(() => this.#pump(), 3),
      setInterval(() => this.#followOutput(), 1000),
      setInterval(() => this.#all((r) => r.feedback()).catch(() => {}), 2000), // a lost connection reports itself
    ];
    return pair.map((device) => device.name);
  }

  #all(action) {
    return Promise.all(this.#receivers.map(action));
  }

  /** Windows gives no sound data while the PC is quiet, so silence is played all the time. */
  #listen() {
    this.#stopListening();
    this.output = defaultOutputId();
    this.silence = new Player(new Int16Array(RATE * 2), true);
    this.loopback = new Loopback();
  }

  #stopListening() {
    this.loopback?.close();
    this.silence?.close();
    this.loopback = this.silence = null;
  }

  #followOutput() {
    if (this.loopback && defaultOutputId() === this.output) return;
    try {
      this.#listen();
    } catch {
      this.#stopListening(); // no output now: try again in a second
    }
  }

  #pump() {
    try {
      for (let piece; (piece = this.loopback?.read()); ) {
        const before = this.#pending.length;
        const all = new Int16Array(before + piece.samples.length);
        all.set(this.#pending);
        all.set(piece.samples, before);
        let at = 0;
        for (; at + STEREO <= all.length; at += STEREO) {
          this.stream.push(all.subarray(at, at + STEREO), piece.time + ((at - before) / 2 / RATE) * 1e9);
        }
        this.#pending = all.slice(at);
      }
    } catch {
      this.#stopListening();
    }
  }

  /** Sends only the newest volume when many come in quickly. */
  async setVolume(volume) {
    this.#volume = volume;
    if (this.#sending) return;
    this.#sending = true;
    try {
      while (this.#volume !== null) {
        const next = this.#volume;
        this.#volume = null;
        await this.#all((r) => r.setVolume(next));
      }
    } finally {
      this.#sending = false;
    }
  }

  statistics() {
    return { packets: this.stream.sent, late: this.stream.late, sent_again: this.stream.resent, slowest_ms: Math.round(this.stream.slowest), clock_round_trip_ms: Math.round(this.clock.roundTrip * 10) / 10 };
  }

  async stop() {
    this.#timers.forEach(clearInterval);
    this.#stopListening();
    await this.#all((r) => r.close());
    this.clock?.stop();
    this.stream?.close();
  }
}

let session = null;

const actions = {
  async start({ delay, volume }) {
    for (let attempt = 1; ; attempt++) {
      session = new Session((error) => {
        if (session?.running) postMessage({ lost: error.message });
      });
      try {
        const names = await session.start(delay, volume);
        session.running = true;
        return names;
      } catch (error) {
        await actions.stop();
        // Right after another connection ended, a HomePod may refuse once.
        if (attempt === 2 || /pair|clock_port/.test(error.message)) throw error;
        await Bun.sleep(1500);
      }
    }
  },
  async stop() {
    const old = session;
    session = null;
    await old?.stop();
  },
  volume: ({ volume }) => session?.setVolume(volume),
  statistics: () => (session?.running ? session.statistics() : null),
};

useFineTimers();
useSoundPriority();
self.onmessage = async ({ data: { id, name, args } }) => {
  try {
    postMessage({ id, result: await actions[name](args ?? {}) });
  } catch (error) {
    postMessage({ id, error: error.message });
  }
};
