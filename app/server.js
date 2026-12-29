// The window's page, and a small REST interface for AI agents and scripts. This PC only (127.0.0.1).
import page from "./window.html" with { type: "text" };

export const PORT = 8765;
export const ADDRESS = `http://127.0.0.1:${PORT}`;
const HELP = {
  about: "Controls the HomePod window. Every element works exactly as if a person used it.",
  "GET /ui": "all elements: id, type, label, value, enabled",
  "GET /ui/{id}": "one element",
  "POST /ui/{id}": 'press a button (no body), or set a value with a JSON body: {"value": 40} or {"value": true}',
  notes: "Starting takes about 3 s: poll GET /ui/status until value is 'streaming'. Test sounds work only while streaming. 409 means the element is disabled right now.",
};

/** Chrome names an unpacked extension after its folder: SHA-256 of the path, written with a to p. */
export function extensionOrigin(folder) {
  const path = Buffer.from(folder[0].toUpperCase() + folder.slice(1), "utf16le");
  const digest = new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, 32);
  return `chrome-extension://${digest.replace(/./g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)))}`;
}

export function describe(element) {
  const { id, type, label, read, use, enabled } = element;
  return { id, type, label: typeof label === "function" ? label() : label, value: read?.() ?? null, enabled: Boolean(use && (enabled?.() ?? true)) };
}

const reply = (status, body) => Response.json(body, { status });

/** `elements`: id -> element. `extension`: the origin of our YouTube extension. */
export function serve(elements, extension, { onOpen, onClose }) {
  async function answer(request, server) {
    const path = new URL(request.url).pathname;
    // Web pages open in a browser must not be able to press buttons here.
    // Our YouTube extension may use the volume, nothing else.
    const origin = request.headers.get("origin");
    const allowed = !origin || origin === ADDRESS || (origin === extension && path === "/ui/volume");
    if (!allowed || ![`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(request.headers.get("host"))) {
      return reply(403, { error: "local programs only" });
    }
    const post = request.method === "POST";
    if (path === "/live" && origin === ADDRESS && server.upgrade(request)) return;
    if (path === "/window" && !post) {
      return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "frame-ancestors 'none'" } });
    }
    if (path === "/" && !post) return reply(200, HELP);
    if (path === "/ui" && !post) return reply(200, [...elements.values()].map(describe));
    const element = path.startsWith("/ui/") && elements.get(path.slice(4));
    if (!element) return reply(404, { error: "not found", elements: [...elements.keys()] });
    if (!post) return reply(200, describe(element));
    if (!element.use) return reply(409, { error: `${element.id} is read-only` });
    if (element.enabled && !element.enabled()) return reply(409, { error: `${element.id} is disabled right now` });
    try {
      const body = await request.text();
      const value = body.trim() ? JSON.parse(body).value : undefined;
      element.check?.(value);
      element.use(value);
    } catch (error) {
      return reply(400, { error: error.message });
    }
    return reply(200, describe(element));
  }

  return Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    fetch: answer,
    websocket: { open: onOpen, close: onClose, message() {} },
  });
}
