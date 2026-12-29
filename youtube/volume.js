// Reads or sets the HomePod volume through the HomePod window's REST interface on this PC.
const WINDOW = "http://127.0.0.1:8765/ui/volume";

async function volume(value) {
  const options = value === undefined ? {} : { method: "POST", body: JSON.stringify({ value }) };
  try {
    const reply = await fetch(WINDOW, { ...options, signal: AbortSignal.timeout(3000) });
    return reply.ok ? (await reply.json()).value : null;
  } catch {
    return null; // the window is closed
  }
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  volume(message.volume).then(respond);
  return true; // the answer comes later
});
