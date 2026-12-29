// Shows YouTube's picture a little late, to match sound that reaches the HomePods late.
// Each new video frame is copied, kept for the chosen time, then drawn on a canvas over the video.
const STEP = 0.05;
const MAX_DELAY = 2;
const VOLUME_STEP = 5;
const MAX_BYTES = 400e6; // of kept frames; the picture is scaled down if it would need more

const settings = { on: true, delay: 0.3 };
let video = null;
let picture, painter, panel, label, toggle, less, more;
let volume = null; // of the HomePods, 0 to 100; null while the HomePod window is closed
let volumeBox, volumeLabel, quieter, louder;
let waiting = []; // frames not shown yet, oldest first: { canvas, due }
let spare = [];
let watching = 0; // changes whenever capturing starts or stops, so that old callbacks end
let frameGap = 1 / 30;
let lastMediaTime = 0;

const isProtected = () => Boolean(video?.mediaKeys);
const isActive = () => Boolean(video) && settings.on && settings.delay > 0 && !isProtected();

function frameSize() {
  const sharp = Math.min(1, (video.clientWidth * devicePixelRatio) / video.videoWidth || 1);
  const frames = settings.delay / frameGap + 3;
  const fits = Math.sqrt(MAX_BYTES / (frames * 4 * video.videoWidth * video.videoHeight));
  const scale = Math.min(sharp, fits);
  return [Math.max(2, Math.round(video.videoWidth * scale)), Math.max(2, Math.round(video.videoHeight * scale))];
}

function keepFrame(shownAt, mediaTime) {
  const gap = (mediaTime - lastMediaTime) / (video.playbackRate || 1);
  if (gap > 0.005 && gap < 0.1) frameGap += (gap - frameGap) * 0.1;
  lastMediaTime = mediaTime;
  const [width, height] = frameSize();
  const canvas = spare.pop() ?? new OffscreenCanvas(width, height);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  canvas.getContext("2d", { alpha: false }).drawImage(video, 0, 0, width, height);
  waiting.push({ canvas, due: shownAt + settings.delay * 1000 });
}

function showDueFrame(now) {
  let frame = null;
  while (waiting.length && waiting[0].due <= now + 4) {
    if (frame) spare.push(frame.canvas);
    frame = waiting.shift();
  }
  if (frame) {
    const { width, height } = frame.canvas;
    if (picture.width !== width || picture.height !== height) {
      picture.width = width;
      picture.height = height;
    }
    painter.drawImage(frame.canvas, 0, 0);
    picture.hidden = false;
    spare.push(frame.canvas);
    spare.length = Math.min(spare.length, 4);
  }
  for (const [side, size] of [["left", video.offsetLeft], ["top", video.offsetTop], ["width", video.offsetWidth], ["height", video.offsetHeight]]) {
    if (picture.style[side] !== `${size}px`) picture.style[side] = `${size}px`;
  }
}

function restart() {
  const mine = ++watching;
  waiting = [];
  spare = [];
  if (picture) picture.hidden = true;
  showSettings();
  if (!isActive()) return;
  const source = video;
  const onFrame = (_now, info) => {
    if (mine !== watching) return;
    if (isProtected()) return restart();
    keepFrame(info.expectedDisplayTime, info.mediaTime);
    source.requestVideoFrameCallback(onFrame);
  };
  const onScreenRefresh = (now) => {
    if (mine !== watching) return;
    showDueFrame(now);
    requestAnimationFrame(onScreenRefresh);
  };
  source.requestVideoFrameCallback(onFrame);
  requestAnimationFrame(onScreenRefresh);
}

function showSettings() {
  if (!panel) return;
  label.textContent = isProtected()
    ? "복사 방지 영상은 늦출 수 없음"
    : settings.on ? `화면 ${settings.delay.toFixed(2)}초 늦춤` : "화면 늦추기 꺼짐";
  toggle.textContent = settings.on ? "끄기" : "켜기";
  toggle.disabled = isProtected();
  less.disabled = !settings.on || isProtected() || settings.delay <= 0;
  more.disabled = !settings.on || isProtected() || settings.delay >= MAX_DELAY;
}

function change(values) {
  Object.assign(settings, values);
  chrome.storage.local.set(settings);
  restart();
}

function changeDelay(step) {
  const delay = Math.round((settings.delay + step) / STEP) * STEP;
  change({ delay: Number(Math.min(MAX_DELAY, Math.max(0, delay)).toFixed(2)) });
}

function showVolume(value) {
  volume = value;
  volumeBox.hidden = volume === null;
  volumeLabel.textContent = `홈팟 ${volume}%`;
  quieter.disabled = volume <= 0;
  louder.disabled = volume >= 100;
}

// volume.js talks to the HomePod window; a page is not allowed to. Without a value it only reads.
async function askVolume(value) {
  try {
    showVolume((await chrome.runtime.sendMessage({ volume: value })) ?? null);
  } catch {
    showVolume(null); // the extension was reloaded: this page needs a reload too
  }
}

function changeVolume(step) {
  showVolume(Math.min(100, Math.max(0, volume + step)));
  askVolume(volume);
}

function makeButton(text, title, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.title = title;
  button.addEventListener("click", () => {
    action();
    button.blur(); // so that the space bar still pauses the video
  });
  return button;
}

function build() {
  picture = document.createElement("canvas");
  picture.className = "homepod-sync-picture";
  painter = picture.getContext("2d", { alpha: false });
  label = document.createElement("span");
  less = makeButton("−", "소리가 화면보다 빠르면 누르세요", () => changeDelay(-STEP));
  more = makeButton("+", "소리가 화면보다 늦으면 누르세요", () => changeDelay(STEP));
  toggle = makeButton("", "홈팟을 쓰지 않을 때는 끄세요", () => change({ on: !settings.on }));
  panel = document.createElement("div");
  panel.className = "homepod-sync-panel";
  volumeLabel = document.createElement("span");
  quieter = makeButton("−", "홈팟 소리 작게", () => changeVolume(-VOLUME_STEP));
  louder = makeButton("+", "홈팟 소리 크게", () => changeVolume(VOLUME_STEP));
  volumeBox = document.createElement("div");
  volumeBox.className = "homepod-sync-volume";
  volumeBox.append(volumeLabel, quieter, louder);
  showVolume(null);
  panel.append(label, less, more, toggle, volumeBox);
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup"]) {
    panel.addEventListener(type, (event) => event.stopPropagation()); // keep the player from pausing
  }
}

function findVideo() {
  const visible = [...document.querySelectorAll("video.html5-main-video")].filter(
    (v) => v.offsetWidth > 0 && v.offsetHeight > 0 && !v.closest("#inline-preview-player"),
  );
  return visible.sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0] ?? null;
}

// YouTube changes pages without reloading, so keep checking which video is on screen.
function follow() {
  const found = findVideo();
  if (found === video && (!found || picture.previousElementSibling === found)) return;
  video = found;
  if (video) {
    video.after(picture);
    (video.closest(".html5-video-player") ?? video.parentElement).append(panel);
  } else {
    picture.remove();
    panel.remove();
  }
  restart();
}

chrome.storage.local.get(settings).then((saved) => {
  Object.assign(settings, saved);
  build();
  follow();
  setInterval(follow, 500);
  askVolume();
  setInterval(() => video && !document.hidden && askVolume(), 1000);
});
chrome.storage.onChanged.addListener((changes) => {
  const values = Object.fromEntries(Object.entries(changes).map(([key, { newValue }]) => [key, newValue]));
  if (Object.entries(values).every(([key, value]) => settings[key] === value)) return;
  Object.assign(settings, values); // changed in another tab
  restart();
});
