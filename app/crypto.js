// Encryption for AirPlay: ChaCha20-Poly1305 (from Windows; Bun has none), and PIN-less HomeKit pairing (SRP-6a).
import { dlopen, ptr } from "bun:ffi";
import { createHash, hkdfSync, randomBytes } from "node:crypto";

const bcrypt = dlopen("bcrypt.dll", {
  BCryptOpenAlgorithmProvider: { args: ["ptr", "ptr", "ptr", "u32"], returns: "u32" },
  BCryptGenerateSymmetricKey: { args: ["u64", "ptr", "ptr", "u32", "ptr", "u32", "u32"], returns: "u32" },
  BCryptEncrypt: { args: ["u64", "ptr", "u32", "ptr", "ptr", "u32", "ptr", "u32", "ptr", "u32"], returns: "u32" },
  BCryptDecrypt: { args: ["u64", "ptr", "u32", "ptr", "ptr", "u32", "ptr", "u32", "ptr", "u32"], returns: "u32" },
}).symbols;

function check(status, what) {
  if (status) throw new Error(`${what} failed: 0x${status.toString(16)}`);
}

let algorithm;
function chacha() {
  if (!algorithm) {
    const slot = new BigUint64Array(1);
    const name = Buffer.from("CHACHA20_POLY1305\0", "utf16le");
    check(bcrypt.BCryptOpenAlgorithmProvider(ptr(slot), ptr(name), null, 0), "ChaCha20");
    algorithm = slot[0];
  }
  return algorithm;
}

const TAG = 16;

/** One direction of an encrypted connection. The nonce is a counter that goes up with every message. */
export class Cipher {
  #key = new BigUint64Array(1);
  #nonce = Buffer.alloc(12);
  #info = Buffer.alloc(88); // BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO
  #done = new Uint32Array(1);
  #count = 0n;

  constructor(key) {
    check(bcrypt.BCryptGenerateSymmetricKey(chacha(), ptr(this.#key), null, 0, ptr(key), key.length, 0), "key");
    this.#info.writeUInt32LE(88, 0);
    this.#info.writeUInt32LE(1, 4);
    this.#info.writeBigUInt64LE(BigInt(ptr(this.#nonce)), 8);
    this.#info.writeUInt32LE(12, 16);
    this.#info.writeUInt32LE(TAG, 48);
  }

  /** The last 8 bytes of the nonce that the next message will use. */
  get nonce() {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(this.#count);
    return bytes;
  }

  #run(action, input, extra, output, tag) {
    this.#nonce.writeBigUInt64LE(this.#count++, 4);
    this.#info.writeBigUInt64LE(BigInt(ptr(extra)), 24);
    this.#info.writeUInt32LE(extra.length, 32);
    this.#info.writeBigUInt64LE(BigInt(ptr(tag)), 40);
    check(action(this.#key[0], ptr(input), input.length, ptr(this.#info), null, 0, ptr(output), output.length, ptr(this.#done), 0), "encryption");
  }

  /** Returns the encrypted data followed by its tag. `extra` is protected but not encrypted. */
  encrypt(data, extra) {
    const out = Buffer.alloc(data.length + TAG);
    this.#run(bcrypt.BCryptEncrypt, data, extra, out.subarray(0, data.length), out.subarray(data.length));
    return out;
  }

  decrypt(sealed, extra) {
    const out = Buffer.alloc(sealed.length - TAG);
    this.#run(bcrypt.BCryptDecrypt, sealed.subarray(0, out.length), extra, out, Buffer.from(sealed.subarray(out.length)));
    return out;
  }
}

export const deriveKey = (secret, salt, info) => Buffer.from(hkdfSync("sha512", secret, salt, info, 32));

// --- SRP-6a with the 3072-bit group of RFC 5054 and SHA-512, as HomeKit uses it --------------------

const N_HEX =
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
  "EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
  "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
  "83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
  "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510" +
  "15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
  "ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
  "BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF";
const N = BigInt(`0x${N_HEX}`);
const G = 5n;
const SIZE = N_HEX.length / 2;

const hash = (...parts) => parts.reduce((h, part) => h.update(part), createHash("sha512")).digest();
const toNumber = (bytes) => BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
const pad = (number) => Buffer.from(number.toString(16).padStart(SIZE * 2, "0"), "hex");
const toBytes = (number) => {
  const hex = number.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex");
};

function power(base, exponent) {
  let result = 1n;
  for (let b = base % N, e = exponent; e; e >>= 1n) {
    if (e & 1n) result = (result * b) % N;
    b = (b * b) % N;
  }
  return result;
}

/** Answers the receiver's salt and public key. Returns our public key, both proofs and the shared secret. */
export function srp(user, password, salt, theirKey) {
  const a = toNumber(randomBytes(32));
  const A = power(G, a);
  const B = toNumber(theirKey);
  const k = toNumber(hash(pad(N), pad(G)));
  const u = toNumber(hash(pad(A), pad(B)));
  const x = toNumber(hash(salt, hash(`${user}:${password}`)));
  const base = (((B - k * power(G, x)) % N) + N) % N;
  const secret = hash(toBytes(power(base, a + u * x)));
  const group = hash(toBytes(N)).map((byte, i) => byte ^ hash(toBytes(G))[i]);
  const proof = hash(group, hash(user), salt, toBytes(A), toBytes(B), secret);
  return { publicKey: toBytes(A), proof, theirProof: hash(toBytes(A), proof, secret), secret };
}
