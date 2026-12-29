// Apple's binary property lists: just what AirPlay needs.

export function encode(root) {
  const objects = [];
  const add = (value) => {
    const index = objects.length;
    objects.push(null);
    if (Array.isArray(value)) objects[index] = { mark: 0xa0, count: value.length, links: value.map(add) };
    else if (value && typeof value === "object" && !(value instanceof Uint8Array)) {
      const keys = Object.keys(value);
      objects[index] = { mark: 0xd0, count: keys.length, links: [...keys.map(add), ...keys.map((key) => add(value[key]))] };
    } else objects[index] = { bytes: scalar(value) };
    return index;
  };
  add(root);
  const parts = [Buffer.from("bplist00")];
  const offsets = [];
  let at = 8;
  for (const { mark, count, links, bytes } of objects) {
    const part = bytes ?? Buffer.concat([start(mark, count), ...links.map(u16)]);
    offsets.push(at);
    at += part.length;
    parts.push(part);
  }
  const end = Buffer.alloc(32);
  end[6] = 4; // bytes per offset
  end[7] = 2; // bytes per link
  end.writeBigUInt64BE(BigInt(objects.length), 8);
  end.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([...parts, ...offsets.map(u32), end]);
}

function u16(value) {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

function u32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function integer(value) {
  const number = BigInt(value);
  const bytes = Buffer.alloc(9);
  bytes[0] = 0x13;
  if (number >= 1n << 63n) { // does not fit in 8 signed bytes
    const big = Buffer.alloc(17);
    big[0] = 0x14;
    big.writeBigUInt64BE(number, 9);
    return big;
  }
  bytes.writeBigInt64BE(number, 1);
  return bytes;
}

const start = (mark, count) => (count < 15 ? Buffer.from([mark | count]) : Buffer.concat([Buffer.from([mark | 15]), integer(count)]));

function scalar(value) {
  if (typeof value === "boolean") return Buffer.from([value ? 9 : 8]);
  if (typeof value === "bigint" || Number.isInteger(value)) return integer(value);
  if (typeof value === "number") {
    const bytes = Buffer.alloc(9);
    bytes[0] = 0x23;
    bytes.writeDoubleBE(value, 1);
    return bytes;
  }
  if (value instanceof Uint8Array) return Buffer.concat([start(0x40, value.length), value]);
  if (/^[\x00-\x7f]*$/.test(value)) return Buffer.concat([start(0x50, value.length), Buffer.from(value)]);
  return Buffer.concat([start(0x60, value.length), Buffer.from(value, "utf16le").swap16()]);
}

export function decode(bytes) {
  const data = Buffer.from(bytes);
  if (data.toString("latin1", 0, 6) !== "bplist") throw new Error("not a binary plist");
  const end = data.subarray(-32);
  const [offsetSize, linkSize] = [end[6], end[7]];
  const table = Number(end.readBigUInt64BE(24));
  const number = (at, size) => size > 6 ? Number(data.readBigUInt64BE(at + size - 8)) : data.readUIntBE(at, size);
  const read = (index) => {
    let at = number(table + index * offsetSize, offsetSize);
    const mark = data[at++];
    const [kind, low] = [mark >> 4, mark & 15];
    if (kind === 0) return low === 9 ? true : low === 8 ? false : null;
    if (kind === 1) {
      const value = low >= 3 ? data.readBigUInt64BE(at + 2 ** low - 8) : BigInt(data.readUIntBE(at, 2 ** low));
      return value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
    }
    if (kind === 2) return low === 2 ? data.readFloatBE(at) : data.readDoubleBE(at);
    if (kind === 3) return data.readDoubleBE(at);
    let count = low;
    if (low === 15) {
      const size = 2 ** (data[at++] & 15);
      count = number(at, size);
      at += size;
    }
    if (kind === 4) return data.subarray(at, at + count);
    if (kind === 5) return data.toString("latin1", at, at + count);
    if (kind === 6) return Buffer.from(data.subarray(at, at + count * 2)).swap16().toString("utf16le");
    const link = (i) => read(number(at + i * linkSize, linkSize));
    if (kind === 10) return Array.from({ length: count }, (_, i) => link(i));
    if (kind === 13) return Object.fromEntries(Array.from({ length: count }, (_, i) => [link(i), link(i + count)]));
    return null;
  };
  return read(Number(end.readBigUInt64BE(16)));
}
