// Checks the detector on made-up recordings, without playing anything. Run: bun test app
import { expect, test } from "bun:test";
import { RATE, analyse, sound } from "./listen.js";

let seed = 1;
const random = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return (seed + 0.5) / 2 ** 32;
};
const bell = () => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());

function noise(kind, length) {
  const out = new Float64Array(length * 2);
  const phase = random() * 6;
  let pitch = 0;
  for (let n = 0; n < length; n++) {
    const t = n / RATE;
    let value = 0;
    if (kind === "voice") { // gliding harmonics with syllables, like speech
      pitch += (140 + 40 * Math.sin(2 * Math.PI * 0.7 * t + phase)) / RATE;
      if (Math.sin(2 * Math.PI * 3.1 * t) > -0.2) for (let h = 1; h < 25; h++) value += Math.sin(2 * Math.PI * h * pitch) / Math.sqrt(h) / 2.5;
    } else if (kind === "music") {
      if (Math.sin(2 * Math.PI * 1.7 * t) > 0) for (const f of [440, 660, 880, 1320]) value += Math.sin(2 * Math.PI * f * t) / 1.4;
    }
    out[n * 2] = kind === "white" ? bell() : value;
    out[n * 2 + 1] = kind === "white" ? bell() : value;
  }
  return out;
}

function recording(which, kind, level, echo) {
  const length = RATE * 5;
  const out = noise(kind, length).map((x) => x * 300);
  if (level) {
    const samples = sound(which);
    const mono = Float64Array.from({ length: samples.length / 2 }, (_, n) => samples[n * 2] + samples[n * 2 + 1]);
    const beep = mono.subarray(0, RATE * 0.2);
    const gain = level / Math.sqrt(beep.reduce((sum, x) => sum + x * x, 0) / beep.length);
    for (const delay of echo ? [2, 2 + echo] : [2]) {
      mono.forEach((x, n) => {
        const at = (Math.round(delay * RATE) + n) * 2;
        if (at + 1 < out.length) {
          out[at] += x * gain;
          out[at + 1] += 0.7 * x * gain;
        }
      });
    }
  }
  return Int16Array.from(out, (x) => Math.max(-32768, Math.min(32767, x)));
}

const BEGIN = Math.round(0.4 * RATE);
const CASES = Array(5).fill(["left", "right", "both"]).flat();

for (const kind of ["white", "voice", "music"]) {
  for (const [name, level] of [["+6 dB", 600], ["0 dB", 300]]) {
    test(`${kind}: every beep found at ${name}`, () => {
      expect(CASES.filter((c) => analyse(recording(c, kind, level), BEGIN, c).correct).length).toBe(CASES.length);
    }, 30000);
  }
  test(`${kind}: nothing found in noise alone`, () => {
    const wrong = [...CASES, ...CASES].filter((c) => Object.values(analyse(recording(c, kind, 0), BEGIN, c).sides).some((side) => side.beeps));
    expect(wrong.length).toBe(0);
  }, 30000);
}

test("pitch and delay are exact", () => {
  const { left } = analyse(recording("left", "white", 600), BEGIN, "left").sides;
  expect(Math.max(...left.pitches.map((p) => Math.abs(p.sent_hz - p.heard_hz)))).toBeLessThanOrEqual(1);
  expect(Math.abs(left.delay_ms - 1600)).toBeLessThanOrEqual(20);
});

test("one speaker 350 ms late is not correct", () => {
  expect(analyse(recording("left", "white", 600, 0.35), BEGIN, "left").correct).toBe(false);
});

test("a side is known by its frequencies, not by the button pressed", () => {
  expect(analyse(recording("right", "white", 600), BEGIN, "left").sides.left.beeps).toBe(0);
  expect(analyse(recording("left", "white", 600), BEGIN, "right").sides.right.beeps).toBe(0);
});

test("one silent side is noticed", () => {
  const { sides } = analyse(recording("left", "white", 600), BEGIN, "both");
  expect(sides.left.beeps).toBe(2);
  expect(sides.right.beeps).toBe(0);
});

test("both sides from one place have no distance", () => {
  expect(analyse(recording("both", "white", 600), BEGIN, "both").left_right_distance).toBeLessThan(0.2);
});
