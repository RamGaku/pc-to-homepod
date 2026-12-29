// Finds the HomePods on the home network with multicast DNS (Bonjour).
import dgram from "node:dgram";
import { networkInterfaces } from "node:os";

const SERVICE = ["_airplay", "_tcp", "local"];
const [A, PTR, TXT, SRV] = [1, 12, 16, 33];

const question = Buffer.concat([
  Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
  ...SERVICE.map((label) => Buffer.from([label.length, ...Buffer.from(label)])),
  Buffer.from([0, 0, PTR, 0, 1]),
]);

function readName(bytes, at) {
  const labels = [];
  let end = null;
  for (let hops = 0; bytes[at] && hops < 50; hops++) {
    if (bytes[at] >= 0xc0) { // the rest is written elsewhere
      end ??= at + 2;
      at = bytes.readUInt16BE(at) & 0x3fff;
    } else {
      labels.push(bytes.toString("utf8", at + 1, at + 1 + bytes[at]));
      at += 1 + bytes[at];
    }
  }
  return { name: labels.join("."), first: labels[0], end: end ?? at + 1 };
}

/** The device described by one answer, or null. */
export function readAnswer(bytes, from) {
  let at = 12;
  for (let i = bytes.readUInt16BE(4); i > 0; i--) at = readName(bytes, at).end + 4;
  const device = { host: from, port: 7000 };
  for (let i = bytes.readUInt16BE(6) + bytes.readUInt16BE(8) + bytes.readUInt16BE(10); i > 0; i--) {
    const { name, first, end } = readName(bytes, at);
    const type = bytes.readUInt16BE(end);
    const start = end + 10;
    at = start + bytes.readUInt16BE(end + 8);
    if (type === A) device.host = [...bytes.subarray(start, start + 4)].join(".");
    if (!name.endsWith(SERVICE.join("."))) continue;
    if (type === SRV) Object.assign(device, { name: first, port: bytes.readUInt16BE(start + 4) });
    if (type === TXT) {
      device.name = first;
      for (let t = start; t < at; t += 1 + bytes[t]) {
        const [key, value] = bytes.toString("utf8", t + 1, t + 1 + bytes[t]).split("=");
        if (key === "tsid") device.pair = value;
      }
    }
  }
  return device.name ? device : null;
}

/** The two HomePods of the first complete stereo pair. */
export async function findPair(seconds = 10) {
  const found = new Map();
  const complete = () => Object.values(Object.groupBy([...found.values()].filter((d) => d.pair), (d) => d.pair)).find((group) => group.length === 2);
  const addresses = Object.values(networkInterfaces()).flat().filter((i) => i.family === "IPv4" && !i.internal);
  const sockets = [];
  try {
    for (const { address } of addresses) {
      const socket = dgram.createSocket("udp4");
      sockets.push(socket);
      socket.on("error", () => {});
      socket.on("message", (bytes, from) => {
        try {
          const device = readAnswer(bytes, from.address);
          if (device) found.set(device.name, device);
        } catch {
          // not a DNS message
        }
      });
      await new Promise((resolve) => {
        socket.once("error", resolve);
        socket.bind(0, address, resolve);
      });
      try {
        socket.setMulticastInterface(address);
      } catch {
        // this network has no multicast
      }
    }
    for (let i = 0; i < seconds * 10; i++) {
      if (i % 10 === 0) for (const socket of sockets) socket.send(question, 5353, "224.0.0.251", () => {});
      await Bun.sleep(100);
      const pair = complete();
      if (pair) return pair.sort((a, b) => (a.name < b.name ? -1 : 1));
    }
  } finally {
    for (const socket of sockets) socket.close();
  }
  throw new Error([...found.values()].some((d) => d.pair) ? "incomplete_stereo_pair" : "pair_not_found");
}
