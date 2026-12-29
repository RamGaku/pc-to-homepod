// Runs in its own thread: test sounds and what the microphones make of them.
import { playTest } from "./listen.js";

self.onmessage = async ({ data: { id, args } }) => {
  try {
    postMessage({ id, result: await playTest(args.test, args.listening) });
  } catch (error) {
    postMessage({ id, error: error.message });
  }
};
