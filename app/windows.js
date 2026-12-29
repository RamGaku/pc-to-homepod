// The parts of Windows this program uses, called directly:
// Core Audio (volume, loudness, the PC's own sound) and WinMM (play, record).
import { CFunction, dlopen, ptr, read } from "bun:ffi";

const ole32 = dlopen("ole32.dll", {
  CoInitializeEx: { args: ["ptr", "u32"], returns: "i32" },
  CoCreateInstance: { args: ["ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  CoTaskMemFree: { args: ["ptr"], returns: "void" },
}).symbols;
const kernel32 = dlopen("kernel32.dll", {
  QueryPerformanceCounter: { args: ["ptr"], returns: "i32" },
  QueryPerformanceFrequency: { args: ["ptr"], returns: "i32" },
  GetCurrentProcess: { args: [], returns: "u64" },
  SetProcessInformation: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
  RtlMoveMemory: { args: ["ptr", "ptr", "u64"], returns: "void" },
}).symbols;
const avrt = dlopen("avrt.dll", {
  AvSetMmThreadCharacteristicsW: { args: ["ptr", "ptr"], returns: "u64" },
}).symbols;
const winmm = dlopen("winmm.dll", {
  timeBeginPeriod: { args: ["u32"], returns: "u32" },
  waveOutOpen: { args: ["ptr", "u32", "ptr", "u64", "u64", "u32"], returns: "u32" },
  waveOutPrepareHeader: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveOutWrite: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveOutReset: { args: ["u64"], returns: "u32" },
  waveOutUnprepareHeader: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveOutClose: { args: ["u64"], returns: "u32" },
  waveInOpen: { args: ["ptr", "u32", "ptr", "u64", "u64", "u32"], returns: "u32" },
  waveInPrepareHeader: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveInAddBuffer: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveInStart: { args: ["u64"], returns: "u32" },
  waveInGetPosition: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveInReset: { args: ["u64"], returns: "u32" },
  waveInUnprepareHeader: { args: ["u64", "ptr", "u32"], returns: "u32" },
  waveInClose: { args: ["u64"], returns: "u32" },
}).symbols;

/** Timers of 1 ms instead of 16 ms, also while the program has no visible window (Windows 11 slows those down). */
export function useFineTimers() {
  const throttling = Uint32Array.of(1, 1 | 4, 0); // version; speed and timer resolution: never reduce
  kernel32.SetProcessInformation(kernel32.GetCurrentProcess(), 4, ptr(throttling), 12);
  winmm.timeBeginPeriod(1);
}

/** Lets this thread go first, as Windows does for its own sound. */
export function useSoundPriority() {
  avrt.AvSetMmThreadCharacteristicsW(ptr(Buffer.from("Pro Audio\0", "utf16le")), ptr(new Uint32Array(1)));
}

// --- Core Audio: COM objects are called through their table of functions -----------------------

function guid(text) {
  const [a, b, c, d, e] = text.split("-");
  const bytes = Buffer.from(a + b + c + d + e, "hex");
  bytes.subarray(0, 4).reverse();
  bytes.subarray(4, 6).reverse();
  bytes.subarray(6, 8).reverse();
  return bytes;
}

const CLSID_ENUMERATOR = guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
const IID_ENUMERATOR = guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
const IID_SESSIONS = guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
const IID_METER = guid("C02216F6-8C67-4B5B-9D00-D008E73E0064");
const IID_VOLUME = guid("5CDF2C82-841E-4546-9722-0CF74078229A");
const IID_CLIENT = guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2");
const IID_CAPTURE = guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317");

const known = new Map();
function method(object, index, args) {
  const address = read.ptr(read.ptr(object, 0), index * 8);
  const key = `${address} ${args}`;
  if (!known.has(key)) known.set(key, new CFunction({ ptr: address, args: ["ptr", ...args], returns: "i32" }));
  return known.get(key);
}

function call(object, index, args, ...values) {
  const result = method(object, index, args)(object, ...values);
  if (result < 0) throw new Error(`Core Audio error 0x${(result >>> 0).toString(16)}`);
}

function get(object, index, args, ...values) {
  const slot = new BigUint64Array(1);
  call(object, index, [...args, "ptr"], ...values, ptr(slot));
  return Number(slot[0]);
}

const release = (object) => object && method(object, 2, [])(object);

function defaultOutput() {
  const slot = new BigUint64Array(1);
  ole32.CoInitializeEx(null, 0);
  const result = ole32.CoCreateInstance(ptr(CLSID_ENUMERATOR), null, 1, ptr(IID_ENUMERATOR), ptr(slot));
  if (result < 0) throw new Error("no audio service");
  const enumerator = Number(slot[0]);
  try {
    return get(enumerator, 4, ["u32", "u32"], 0, 0);
  } finally {
    release(enumerator);
  }
}

/** Changes when another output becomes the default, for example when headphones are plugged in. */
export function defaultOutputId() {
  let device;
  try {
    device = defaultOutput();
    const text = get(device, 5, []);
    let id = "";
    for (let at = 0, code; (code = read.u16(text, at)); at += 2) id += String.fromCharCode(code);
    ole32.CoTaskMemFree(text);
    return id;
  } catch {
    return null;
  } finally {
    release(device);
  }
}

/**
 * Loudest app playing on the default Windows output, 0 to 1. Reads each app rather than the device,
 * whose level drops with the PC volume. What is sent to the HomePods does not.
 */
export class AppMeters {
  #meters = [];
  #age = 0;
  #value = new Float32Array(1);

  read() {
    if (this.#age-- <= 0) this.#find(); // finding the apps is slow, reading them is not
    let loudest = 0;
    for (const meter of this.#meters) {
      try {
        call(meter, 3, ["ptr"], ptr(this.#value));
        loudest = Math.max(loudest, this.#value[0]);
      } catch {
        this.#age = 0; // the app or the output is gone
      }
    }
    return loudest;
  }

  #find() {
    this.#age = 10;
    this.#meters.forEach(release);
    this.#meters = [];
    const held = [];
    const hold = (object) => (held.push(object), object);
    try {
      const device = hold(defaultOutput());
      const manager = hold(get(device, 3, ["ptr", "u32", "ptr"], ptr(IID_SESSIONS), 1, null));
      const sessions = hold(get(manager, 5, []));
      const count = new Int32Array(1);
      call(sessions, 3, ["ptr"], ptr(count));
      for (let i = 0; i < count[0]; i++) {
        this.#meters.push(get(hold(get(sessions, 4, ["i32"], i)), 0, ["ptr"], ptr(IID_METER)));
      }
    } catch {
      // no output device, or an app closed just now
    } finally {
      held.reverse().forEach(release);
    }
  }
}

/** Volume (0 to 1) and mute of the output that was the default when this was made. */
export class PcVolume {
  #control;
  #volume = new Float32Array(1);
  #muted = new Int32Array(1);

  constructor() {
    const device = defaultOutput();
    try {
      this.#control = get(device, 3, ["ptr", "u32", "ptr"], ptr(IID_VOLUME), 1, null);
    } finally {
      release(device);
    }
  }

  read() {
    call(this.#control, 9, ["ptr"], ptr(this.#volume));
    call(this.#control, 15, ["ptr"], ptr(this.#muted));
    return { volume: this.#volume[0], muted: this.#muted[0] !== 0 };
  }

  setVolume(volume) {
    call(this.#control, 7, ["f32", "ptr"], volume, null);
  }

  setMuted(muted) {
    call(this.#control, 14, ["i32", "ptr"], muted ? 1 : 0, null);
  }

  close() {
    release(this.#control);
    this.#control = null;
  }
}

// --- the sound format used everywhere: 44.1 kHz, 16 bit, stereo -----------------------------------

const RATE = 44100;
const FORMAT = new Uint8Array(18);
{
  const view = new DataView(FORMAT.buffer);
  view.setUint16(0, 1, true); // PCM
  view.setUint16(2, 2, true);
  view.setUint32(4, RATE, true);
  view.setUint32(8, RATE * 4, true);
  view.setUint16(12, 4, true);
  view.setUint16(14, 16, true);
}

/** Everything the PC plays, taken before the PC volume and mute are applied. */
export class Loopback {
  #client;
  #capture;
  #data = new BigUint64Array(1);
  #count = new Uint32Array(1);
  #flags = new Uint32Array(1);
  #time = new BigUint64Array(1);
  #clockOffset;

  constructor() {
    const device = defaultOutput();
    try {
      this.#client = get(device, 3, ["ptr", "u32", "ptr"], ptr(IID_CLIENT), 1, null);
    } finally {
      release(device);
    }
    const flags = 0x00020000 | 0x08000000 | 0x80000000; // loopback, and let Windows convert to our format
    const buffer = 2_000_000n; // 0.2 s, in units of 100 ns
    call(this.#client, 3, ["u32", "u32", "i64", "i64", "ptr", "ptr"], 0, flags >>> 0, buffer, 0n, ptr(FORMAT), null);
    this.#capture = get(this.#client, 14, ["ptr"], ptr(IID_CAPTURE));
    const ticks = new BigInt64Array(1);
    const perSecond = new BigInt64Array(1);
    kernel32.QueryPerformanceFrequency(ptr(perSecond));
    kernel32.QueryPerformanceCounter(ptr(ticks));
    this.#clockOffset = Bun.nanoseconds() - (Number(ticks[0]) / Number(perSecond[0])) * 1e9;
    call(this.#client, 10, []);
  }

  /** The next piece as { samples, time }, or null if there is none yet. `time` is on the clock of Bun.nanoseconds(). */
  read() {
    const result = method(this.#capture, 3, ["ptr", "ptr", "ptr", "ptr", "ptr"])(
      this.#capture, ptr(this.#data), ptr(this.#count), ptr(this.#flags), null, ptr(this.#time));
    if (result < 0) throw new Error("output_gone");
    const count = this.#count[0];
    if (!count) return null;
    const samples = new Int16Array(count * 2);
    if (!(this.#flags[0] & 2)) kernel32.RtlMoveMemory(ptr(samples), Number(this.#data[0]), samples.byteLength); // 2: silence
    const badTime = this.#flags[0] & 4;
    const time = badTime ? Bun.nanoseconds() - (count / RATE) * 1e9 : Number(this.#time[0]) * 100 + this.#clockOffset;
    call(this.#capture, 4, ["u32"], count);
    return { samples, time };
  }

  close() {
    method(this.#client, 11, [])(this.#client);
    release(this.#capture);
    release(this.#client);
  }
}

// --- WinMM -------------------------------------------------------------------------------------

const DEFAULT_DEVICE = 0xffffffff;
const HEADER_SIZE = 48;

function check(result, what) {
  if (result) throw new Error(`${what}: Windows sound error ${result}`);
}

function header(samples, flags = 0, loops = 0) {
  const bytes = new Uint8Array(HEADER_SIZE);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, BigInt(ptr(samples)), true);
  view.setUint32(8, samples.byteLength, true);
  view.setUint32(24, flags, true);
  view.setUint32(28, loops, true);
  return { bytes, view, samples };
}

/** Plays Int16 stereo samples once, or again and again until close(). */
export class Player {
  #handle;
  #header;

  constructor(samples, forever = false) {
    const slot = new BigUint64Array(1);
    check(winmm.waveOutOpen(ptr(slot), DEFAULT_DEVICE, ptr(FORMAT), 0n, 0n, 0), "speaker");
    this.#handle = slot[0];
    this.#header = header(samples);
    check(winmm.waveOutPrepareHeader(this.#handle, ptr(this.#header.bytes), HEADER_SIZE), "speaker");
    if (forever) {
      this.#header.view.setUint32(24, this.#header.view.getUint32(24, true) | 0x4 | 0x8, true); // first and last of the loop
      this.#header.view.setUint32(28, 0xffffffff, true);
    }
    check(winmm.waveOutWrite(this.#handle, ptr(this.#header.bytes), HEADER_SIZE), "speaker");
  }

  close() {
    winmm.waveOutReset(this.#handle);
    winmm.waveOutUnprepareHeader(this.#handle, ptr(this.#header.bytes), HEADER_SIZE);
    winmm.waveOutClose(this.#handle);
  }
}

/** Records both microphones for up to `seconds`. */
export class Recorder {
  #handle;
  #header;

  constructor(seconds) {
    const slot = new BigUint64Array(1);
    check(winmm.waveInOpen(ptr(slot), DEFAULT_DEVICE, ptr(FORMAT), 0n, 0n, 0), "microphone");
    this.#handle = slot[0];
    this.#header = header(new Int16Array(Math.round(seconds * RATE) * 2));
    check(winmm.waveInPrepareHeader(this.#handle, ptr(this.#header.bytes), HEADER_SIZE), "microphone");
    check(winmm.waveInAddBuffer(this.#handle, ptr(this.#header.bytes), HEADER_SIZE), "microphone");
    check(winmm.waveInStart(this.#handle), "microphone");
  }

  /** Samples recorded so far, per microphone. */
  position() {
    const time = new Uint32Array(3);
    time[0] = 2; // in samples
    check(winmm.waveInGetPosition(this.#handle, ptr(time), 12), "microphone");
    return time[0] === 2 ? time[1] : Math.floor(time[1] / 4); // some drivers answer in bytes
  }

  stop() {
    winmm.waveInReset(this.#handle);
    const { bytes, view, samples } = this.#header;
    const recorded = view.getUint32(12, true) / 2;
    winmm.waveInUnprepareHeader(this.#handle, ptr(bytes), HEADER_SIZE);
    winmm.waveInClose(this.#handle);
    return samples.subarray(0, recorded);
  }
}
