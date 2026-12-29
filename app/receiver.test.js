// A lost connection must never leave the program waiting. Run with: bun test app
import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { Receiver } from "./receiver.js";

let server;
afterEach(() => server?.close());

function fakeHomePod(onConnection) {
  server = net.createServer(onConnection);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

const within = (ms, promise) => Promise.race([promise.then(() => "done"), Bun.sleep(ms).then(() => "still waiting")]);

test("stops after the HomePod closed the connection", async () => {
  const port = await fakeHomePod((socket) => (socket.on("error", () => {}), socket.once("data", () => socket.end())));
  const lost = [];
  const receiver = new Receiver({ name: "test", host: "127.0.0.1", port }, (error) => lost.push(error));
  await expect(receiver.connect()).rejects.toThrow("closed");
  expect(lost.length).toBe(1);
  await expect(receiver.feedback()).rejects.toThrow("closed");
  expect(await within(1000, receiver.close())).toBe("done");
}, 4000);

test("stops after the HomePod no longer answered", async () => {
  const port = await fakeHomePod((socket) => (socket.on("error", () => {}), socket.resume()));
  const receiver = new Receiver({ name: "test", host: "127.0.0.1", port });
  await expect(receiver.connect()).rejects.toThrow("timeout");
  expect(await within(1000, receiver.close())).toBe("done");
}, 10000);

test("stops when there is nothing to connect to", async () => {
  const port = await fakeHomePod(() => {});
  await new Promise((resolve) => server.close(resolve));
  const receiver = new Receiver({ name: "test", host: "127.0.0.1", port });
  await expect(receiver.connect()).rejects.toThrow();
  expect(await within(1000, receiver.close())).toBe("done");
}, 10000);
