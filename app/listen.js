// Plays a test sound and finds exactly its frequencies in the PC microphones with an FFT.
//
// The left channel plays four low pitches and the right channel four high ones, so the frequencies alone
// tell which side is heard, even when both play at once. A pitch counts only if it stands out from the
// frequencies right beside it, so voices, fans and knocks do not pass as our sound.
// Recordings are analysed in memory and never saved. Needs two microphones, as in most laptops.
import { Player, Recorder } from "./windows.js";

export const RATE = 44100;
const SIZE = 4096; // FFT window: 93 ms, 10.8 Hz per bin
const HOP = 441; // 10 ms
const BINS = [52, 67, 82, 102, 123, 145, 167, 195]; // 560 to 2100 Hz, exactly on FFT bins
const PITCHES = BINS.map((bin) => (bin * RATE) / SIZE);
const BEEP = 0.2; // seconds
const GAP = 0.4;
const STANDS_OUT = 12; // dB above the neighbouring frequencies
const EXACT = 3; // Hz; a voice glides, our pitches do not. Echo in the room moves them by up to 3 Hz
const HOMEPOD_AFTER = 0.25; // s; the PC's own speaker arrives sooner, the HomePods later
const LOW = [0, 1, 2, 3];
const HIGH = [4, 5, 6, 7];
const LEVEL = 0.1; // of each pitch
// What each beep plays: [left, right]. The last beep of "both" swaps the pitches: hearing the same
// pitch from each side shows whether the two sides come from different places.
const TESTS = {
  left: [[LOW, []], [LOW, []]],
  right: [[[], HIGH], [[], HIGH]],
  both: [[LOW, HIGH], [LOW, HIGH], [HIGH, LOW]],
};
const NEAR = 22; // bins on each side that a pitch is compared with

const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
const round = (value, digits) => Number(value.toFixed(digits));

function median(values) {
  const sorted = Float64Array.from(values).sort();
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Stereo samples of a test: "left", "right" or "both". */
export function sound(test) {
  const beep = Math.round(RATE * BEEP);
  const every = beep + Math.round(RATE * GAP);
  const samples = new Int16Array(every * TESTS[test].length * 2);
  TESTS[test].forEach((channels, b) => channels.forEach((pitches, channel) => {
    for (let n = 0; n < beep; n++) {
      const edge = Math.min(1, Math.min(n, beep - 1 - n) / RATE / 0.004);
      let value = 0;
      for (const i of pitches) value += Math.sin((2 * Math.PI * PITCHES[i] * n) / RATE + 1.7 * i * i);
      samples[(b * every + n) * 2 + channel] = LEVEL * edge * value * 32767;
    }
  }));
  return samples;
}

// --- FFT ---------------------------------------------------------------------------------------

const tables = new Map();
function table(size) {
  if (!tables.has(size)) {
    const cos = new Float64Array(size / 2);
    const sin = new Float64Array(size / 2);
    for (let i = 0; i < size / 2; i++) {
      cos[i] = Math.cos((2 * Math.PI * i) / size);
      sin[i] = Math.sin((2 * Math.PI * i) / size);
    }
    tables.set(size, { cos, sin });
  }
  return tables.get(size);
}

/** Fast Fourier transform in place. The length must be a power of two. */
function fft(re, im) {
  const size = re.length;
  const { cos, sin } = table(size);
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let half = 1; half < size; half *= 2) {
    const step = size / (2 * half);
    for (let start = 0; start < size; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step];
        const s = sin[k * step];
        const a = start + k;
        const b = a + half;
        const r = re[b] * c + im[b] * s;
        const i = im[b] * c - re[b] * s;
        re[b] = re[a] - r;
        im[b] = im[a] - i;
        re[a] += r;
        im[a] += i;
      }
    }
  }
}

/** Both microphones in one FFT: one as the real part, one as the imaginary part. */
function transform(recording, from, length, size) {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < length; i++) {
    const at = (from + i) * 2;
    if (at + 1 >= recording.length) break;
    const fade = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
    re[i] = recording[at] * fade;
    im[i] = recording[at + 1] * fade;
  }
  fft(re, im);
  /** One frequency as [re, im] of the first microphone, then of the second. */
  return (bin) => {
    const [a, b, c, d] = [re[bin], im[bin], re[size - bin], im[size - bin]];
    return [(a + c) / 2, (b - d) / 2, (b + d) / 2, (c - a) / 2];
  };
}

const power = ([a, b, c, d]) => a * a + b * b + c * c + d * d;

// --- finding our beeps ---------------------------------------------------------------------------

/** Every 10 ms: the power of each frequency we need, and our pitches in both microphones. */
function spectrum(recording) {
  const scale = 4 / SIZE;
  const frames = [];
  for (let from = 0; from <= recording.length / 2; from += HOP) {
    const at = transform(recording, from, SIZE, SIZE);
    const powers = new Float64Array(BINS.at(-1) + NEAR + 1);
    for (let bin = BINS[0] - NEAR; bin < powers.length; bin++) powers[bin] = (power(at(bin)) * scale * scale) / 2;
    frames.push({ powers, pitches: BINS.map(at) });
  }
  return frames;
}

/** [[first frame, end frame], ...] of the beeps, and how many dB they are above the neighbouring frequencies. */
function findBeeps(frames, which) {
  const ours = (bin) => BINS.some((b) => Math.abs(bin - b) <= 3);
  const rows = which.map((i) => {
    const near = range(BINS[i] - NEAR, BINS[i] + NEAR + 1).filter((bin) => !ours(bin));
    const ratio = [];
    const size = [];
    for (const { powers } of frames) {
      const floor = median(near.map((bin) => powers[bin])) + 0.05;
      ratio.push(10 * Math.log10(powers[BINS[i]] / floor + 1e-9));
      size.push(Math.sqrt(powers[BINS[i]]));
    }
    return { ratio, size };
  });
  // Most pitches must be there at once: judge by the 2nd weakest of the 4.
  const ratio = frames.map((_, f) => rows.map((row) => row.ratio[f]).sort((a, b) => a - b)[1]);
  const clear = range(0, frames.length).filter((f) => ratio[f] > STANDS_OUT);
  if (!clear.length) return { beeps: [], above: 0 };
  const loudest = rows.map((row) => Math.max(1e-9, ...clear.map((f) => row.size[f])));
  const size = new Map(clear.map((f) => [f, median(rows.map((row, i) => row.size[f] / loudest[i]))]));
  // Compare with the loudest moment nearby: one HomePod may be much closer to the microphones than the other.
  const nearby = (f) => Math.max(...range(f - 30, f + 31).map((other) => size.get(other) ?? 0));
  const on = clear.filter((f) => size.get(f) > 0.4 * nearby(f));
  const beeps = [];
  for (const f of on) {
    const last = beeps.at(-1);
    if (last && f - last[1] < 5) last[1] = f + 1;
    else beeps.push([f, f + 1]);
  }
  // Our beeps are 200 ms long, plus some echo.
  return { beeps: beeps.filter(([a, b]) => b - a >= 10 && b - a <= 45), above: median(on.map((f) => ratio[f])) };
}

/** Exact frequency heard for each pitch, from a longer, finer FFT of each beep. */
function measurePitches(recording, beeps, which) {
  const size = 1 << 17;
  const spectra = [];
  for (const [first] of beeps) {
    const start = first * HOP + SIZE / 2; // the window at `first` is centred on the beep's start
    const length = Math.min(Math.trunc(RATE * 0.15), recording.length / 2 - start);
    if (length > SIZE) spectra.push(transform(recording, start, length, size));
  }
  if (!spectra.length) return [];
  return which.map((i) => {
    let best = 0;
    let most = -1;
    for (let bin = Math.trunc(((PITCHES[i] - 15) * size) / RATE); bin < Math.trunc(((PITCHES[i] + 15) * size) / RATE); bin++) {
      const total = spectra.reduce((sum, at) => sum + power(at(bin)), 0);
      if (total > most) [best, most] = [bin, total];
    }
    return { sent_hz: round(PITCHES[i], 1), heard_hz: round((best * RATE) / size, 1) };
  });
}

function isOurs(recording, beep, which) {
  const exact = measurePitches(recording, [beep], which).filter((p) => Math.abs(p.sent_hz - p.heard_hz) <= EXACT);
  return exact.length >= which.length * 0.75;
}

/** How each pitch reached the second microphone compared with the first: one complex number per pitch. */
function placeOf(frames, beeps, which) {
  const heard = beeps.flatMap(([first]) => frames.slice(first + 2, first + 16));
  return which.map((i) => {
    let [re, im, all] = [0, 0, 0];
    for (const { pitches } of heard) {
      const [a, b, c, d] = pitches[i];
      re += c * a + d * b;
      im += d * a - c * b;
      all += a * a + b * b;
    }
    return [re / all, im / all];
  });
}

/** What the microphones heard. `begin` is the sample at which playback started. */
export function analyse(recording, begin, test, homepodAfter = HOMEPOD_AFTER) {
  const frames = spectrum(recording);
  // A frame's window is half full of beep when its centre is at the beep's start.
  const seconds = ([first]) => (first * HOP + SIZE / 2 - begin) / RATE;
  let pc = false;
  const groups = [LOW, HIGH].map((which) => {
    const { beeps, above } = findBeeps(frames, which);
    const ours = beeps.filter((beep) => seconds(beep) >= 0 && isOurs(recording, beep, which));
    pc ||= ours.some((beep) => seconds(beep) < homepodAfter);
    return { which, above, beeps: ours.filter((beep) => seconds(beep) >= homepodAfter) };
  });
  const first = Math.min(...groups.flatMap(({ beeps }) => beeps.map(seconds)));
  const sides = {};
  const heard = new Map(); // pitches, then side -> the beeps that brought them
  for (const [s, side] of ["left", "right"].entries()) {
    if (test !== "both" && test !== side) continue;
    let [delay, above, count] = [null, 0, 0];
    const pitches = [];
    for (const { which, above: level, beeps } of groups) {
      const mine = beeps.filter((beep) => TESTS[test][Math.round((seconds(beep) - first) / (BEEP + GAP))]?.[s] === which);
      if (!mine.length) continue;
      count += mine.length;
      above = Math.max(above, level);
      delay = Math.min(delay ?? Infinity, seconds(mine[0]) - Math.round((seconds(mine[0]) - first) / (BEEP + GAP)) * (BEEP + GAP));
      pitches.push(...measurePitches(recording, mine, which));
      heard.set(which, { ...heard.get(which), [side]: mine });
    }
    sides[side] = { beeps: count, delay_ms: count ? Math.round(delay * 1000) : null, above_noise_db: count ? round(above, 1) : null, pitches };
  }
  const found = Object.values(sides);
  const expected = TESTS[test].length;
  const result = {
    heard: found.every((side) => side.beeps > 0),
    correct: found.every((side) => side.beeps === expected),
    expected_beeps: expected,
    pc_speaker_heard: pc,
    sides,
  };
  if (test === "both" && result.heard) result.left_right_gap_ms = Math.abs(sides.left.delay_ms - sides.right.delay_ms);
  if (test === "both" && result.correct) {
    // The same pitches from the other side, compared with the same pitches from the same side again.
    const place = (beeps, which) => placeOf(frames, beeps, which);
    const [low, high] = [heard.get(LOW), heard.get(HIGH)];
    const across = distance(place(low.left, LOW), place(low.right, LOW)) + distance(place(high.right, HIGH), place(high.left, HIGH));
    const again = distance(place([low.left[0]], LOW), place([low.left[1]], LOW)) + distance(place([high.right[0]], HIGH), place([high.right[1]], HIGH));
    result.left_right_distance = round(across / 2, 2);
    result.same_side_distance = round(again / 2, 2);
  }
  return result;
}

/** Play the test sound, and if `listening`, record it and return what analyse() says. */
export async function playTest(test, listening) {
  const samples = sound(test);
  const length = (samples.length / 2 / RATE) * 1000;
  if (!listening) {
    const player = new Player(samples);
    await Bun.sleep(length + 100);
    player.close();
    return null;
  }
  const recorder = new Recorder(6);
  let player, begin, recording;
  try {
    await Bun.sleep(400);
    begin = recorder.position();
    player = new Player(samples);
    await Bun.sleep(length + 1500);
  } finally {
    player?.close();
    recording = recorder.stop();
  }
  if (!begin) throw new Error("마이크 소리가 안 들어옴. Windows 설정에서 마이크 권한 확인");
  return analyse(recording, begin, test);
}

/** How differently two sounds reached the microphones. 0 = same place, larger = different places. */
function distance(one, two) {
  const size = ([re, im]) => Math.hypot(re, im);
  const apart = one.map((a, i) => size([a[0] - two[i][0], a[1] - two[i][1]]) / (size(a) + size(two[i]) + 1e-9));
  return apart.reduce((sum, value) => sum + value, 0) / apart.length;
}
