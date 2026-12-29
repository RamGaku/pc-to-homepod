// HomePod stereo pair sender: sends PC sound to both HomePods, with test sounds.
import { existsSync } from "node:fs";
import path from "node:path";
import { ADDRESS, describe, extensionOrigin, serve } from "./server.js";
import { VolumeLink } from "./volume.js";
import { AppMeters, defaultOutputId, useFineTimers } from "./windows.js";

const COMPILED = !path.basename(process.execPath).toLowerCase().startsWith("bun");
const ROOT = COMPILED ? path.dirname(process.execPath) : path.dirname(import.meta.dir);

// Sound reaches the HomePods' speakers about 0.31 s later than the delay asked for. Below -0.12 s sounds get lost.
const DELAY = { low: -0.03, stable: 0.7 };
// How differently left and right reach the microphones. Measured: one HomePod twice 0.03 to 0.17, both HomePods 0.41 to 0.49.
const [SAME_PLACE, SEPARATE] = [0.2, 0.3];
const TONES = { left: "왼쪽", right: "오른쪽", both: "양쪽" };
const ERRORS = {
  pair_not_found: "홈팟 두 대를 못 찾음. 같은 Wi-Fi인지, 전원이 켜져 있는지 확인",
  incomplete_stereo_pair: "스테레오 페어 중 한 대만 보임. 다른 홈팟 전원 확인",
  clock_port_in_use: "다른 AirPlay 프로그램이 켜져 있음. 끄고 다시 시작",
  clock_not_found: "홈팟과 시간을 못 맞춤. 다시 시작",
  timeout: "홈팟이 응답 없음. 다시 시작",
  authentication: "홈팟이 연결 거부. 홈 앱의 스피커 접근 권한 확인",
};

/** Calls into a thread; each call returns a promise. */
function thread(file, onEvent) {
  const worker = new Worker(file);
  const waiting = new Map();
  let count = 0;
  worker.onmessage = ({ data }) => {
    if (data.id === undefined) return onEvent?.(data);
    const { resolve, reject } = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) reject(new Error(data.error));
    else resolve(data.result);
  };
  return (name, args) =>
    new Promise((resolve, reject) => {
      waiting.set(++count, { resolve, reject });
      worker.postMessage({ id: count, name, args });
    });
}

const sound = thread(new URL("./sound.js", import.meta.url).href, ({ lost }) => onLost(lost));
const ear = thread(new URL("./ear.js", import.meta.url).href);
const meters = new AppMeters();

let state = "stopped"; // stopped, starting, streaming, stopping
let detail = "";
let failed = false;
let volume = 35;
let level = 0;
let playing = false;
let testResult = null;
let note = { text: "", colour: "grey" };
let link = null;
let output = null;
let statistics = null;
let lastLost = null; // why and when a HomePod last dropped the connection
const options = { mute_pc: true, low_delay: true, listen: true, mute_homepod: false };

const loudness = () => (options.mute_homepod ? 0 : volume / 100);

function show(next, text = "", error = false) {
  state = next;
  detail = text;
  failed = error;
  linkVolume();
}

function linkVolume() {
  link?.stop();
  link = null;
  if (state !== "streaming") return;
  output = defaultOutputId();
  link = new VolumeLink(volume / 100, options.mute_pc, (value) => setVolume(value * 100, true),
    (muted) => setSilent(muted ?? !options.mute_homepod));
}

async function start() {
  show("starting", "홈팟 찾는 중");
  try {
    const names = await sound("start", { delay: options.low_delay ? DELAY.low : DELAY.stable, volume: loudness() });
    note = { text: "", colour: "grey" };
    show("streaming", names.join(" + "));
    sendVolume();
  } catch (error) {
    show("stopped", ERRORS[error.message] ?? `연결 실패: ${error.message}`, true);
  }
}

async function stop() {
  show("stopping");
  await sound("stop").catch(() => {});
  show("stopped");
}

async function onLost(reason) {
  if (state !== "streaming") return;
  lastLost = `${reason}, ${new Date().toLocaleString("sv")}`;
  await stop();
  // A HomePod that says nothing is out of reach; one that closes the connection plays for another device.
  if (reason === "timeout" || /UNREACH|TIMEDOUT/.test(reason)) await start();
  else show("stopped", "연결 끊김. 다른 기기가 홈팟을 쓰는 중일 수 있음", true);
}

function sendVolume() {
  if (state === "streaming") sound("volume", { volume: loudness() }).catch(() => {});
}

function setVolume(value, fromPc = false) {
  volume = value;
  options.mute_homepod = false;
  if (!fromPc) link?.set(volume / 100);
  sendVolume();
}

function setSilent(value) {
  options.mute_homepod = value;
  sendVolume();
}

async function test(id) {
  const name = TONES[id];
  playing = true;
  testResult = { test: name, running: true };
  note = { text: options.listen ? `${name} 듣는 중` : `${name} 재생 중`, colour: "grey" };
  let error = null;
  let heard = null;
  try {
    heard = await ear("test", { test: id, listening: options.listen });
  } catch (failure) {
    error = failure.message;
  }
  playing = false;
  testResult = { test: name, running: false, error };
  if (error) note = { text: `테스트 실패: ${error}`, colour: "red" };
  else if (heard) judge(heard);
  else note = { text: "", colour: "grey" };
}

function judge(result) {
  Object.assign(testResult, result);
  const want = result.expected_beeps;
  const lines = [];
  let colour = result.correct ? "green" : "amber";
  for (const [side, found] of Object.entries(result.sides)) {
    const name = TONES[side];
    if (found.beeps === want) lines.push(`${name}: 정상, 지연 ${(found.delay_ms / 1000).toFixed(2)}초`);
    else if (found.beeps) lines.push(`${name}: ${want}번 중 ${found.beeps}번 들림`);
    else lines.push(`${name}: 안 들림. 음량을 올리고 다시`);
  }
  if (result.left_right_gap_ms !== undefined) lines.push(`좌우 시간 차: ${(result.left_right_gap_ms / 1000).toFixed(2)}초`);
  if (result.pc_speaker_heard) lines.push("PC 스피커에서도 소리 남");
  const apart = result.left_right_distance;
  if (apart !== undefined) {
    const separate = apart >= SEPARATE && apart > 2 * result.same_side_distance ? true : apart <= SAME_PLACE ? false : null;
    testResult.left_right_separate = separate;
    lines.push(separate ? "좌우 분리: 정상" : separate === false ? "좌우가 같은 곳에서 남" : "좌우 분리: 애매함. 다시 테스트");
    if (!separate) colour = "amber";
  }
  note = { text: lines.join("\n"), colour };
}

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.publish("window", JSON.stringify({ close: true }));
  setTimeout(() => process.exit(), 8000);
  link?.stop();
  link = null;
  await sound("stop").catch(() => {});
  process.exit();
}

// --- everything in the window, for the page and for REST --------------------------------------------

function percent(value) {
  if (typeof value !== "number" || !(value >= 0 && value <= 100)) throw new Error("value must be a number from 0 to 100");
}

function onOff(value) {
  if (typeof value !== "boolean") throw new Error("value must be true or false");
}

const stopped = () => state === "stopped";
const checkbox = (id, label, enabled, use = (value) => (options[id] = value)) => ({ id, type: "checkbox", label, read: () => options[id], use, enabled, check: onOff });
const tone = (id) => ({ id: `test_${id}`, type: "button", label: `테스트음 ${TONES[id]}`, use: () => void test(id), enabled: () => state === "streaming" && !playing });

const elements = new Map([
  { id: "status", type: "text", label: "상태", read: () => state },
  { id: "detail", type: "text", label: "설명", read: () => detail },
  { id: "start_stop", type: "button", label: () => (state === "streaming" || state === "stopping" ? "중지" : "시작"),
    use: () => void (stopped() ? start() : stop()), enabled: () => stopped() || state === "streaming" },
  checkbox("mute_pc", "전송 중 PC 스피커 끄기", stopped),
  checkbox("low_delay", "지연 줄이기", stopped),
  tone("left"), tone("right"), tone("both"),
  checkbox("listen", "마이크로 확인 (녹음 저장 안 함)", () => !playing),
  { id: "test_result", type: "text", label: "마지막 테스트 결과", read: () => testResult },
  { id: "statistics", type: "text", label: "전송 기록", read: () => statistics && { ...statistics, last_lost: lastLost } },
  { id: "volume", type: "slider", label: "홈팟 음량", read: () => Math.round(volume), use: (value) => setVolume(value), check: percent },
  checkbox("mute_homepod", "홈팟 음소거", undefined, setSilent),
  { id: "pc_level", type: "meter", label: "PC 소리", read: () => Math.round(100 * Math.sqrt(level)) },
  { id: "close", type: "button", label: "창 닫기", use: () => void setTimeout(close, 50) },
].map((element) => [element.id, element]));

// --- window ---------------------------------------------------------------------------------------

function openWindow() {
  const folders = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const browsers = ["Microsoft\\Edge\\Application\\msedge.exe", "Google\\Chrome\\Application\\chrome.exe"];
  const browser = browsers.flatMap((file) => folders.map((folder) => path.join(folder, file))).find(existsSync);
  return Bun.spawn([browser, `--app=${ADDRESS}/window`, `--user-data-dir=${path.join(ROOT, "data", "window")}`, "--window-size=400,690",
    "--no-first-run", "--no-default-browser-check", "--disable-background-mode", "--disable-sync", "--disable-extensions",
    "--disable-features=MediaRouter,DialMediaRouteProvider,msEdgeSleepingTabs"], { stdio: ["ignore", "ignore", "ignore"] });
}

let windows = 0;
let leaving;
let server;
try {
  server = serve(elements, extensionOrigin(path.join(ROOT, "youtube")), {
    onOpen(socket) {
      windows++;
      clearTimeout(leaving);
      socket.subscribe("window");
    },
    onClose() {
      if (--windows === 0) leaving = setTimeout(close, 1500); // unless the page is only reloading
    },
  });
} catch {
  await openWindow().exited; // already running: this only adds a window to it
  process.exit();
}
useFineTimers();
if (!process.argv.includes("--no-window")) {
  openWindow();
  leaving = setTimeout(close, 30000); // the window never appeared
}
setInterval(() => {
  level = Math.max(meters.read(), level * 0.8);
  if (windows) server.publish("window", JSON.stringify({ elements: [...elements.values()].map(describe), failed, note }));
}, 100);
setInterval(async () => {
  if (state === "streaming") statistics = await sound("statistics").catch(() => null);
}, 1000);
setInterval(() => state === "streaming" && defaultOutputId() !== output && linkVolume(), 1000);
