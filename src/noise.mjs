// Clean-room implementation of the Muse gateway's Noise XX channel and the
// small protobuf envelope subset it carries: Noise_XX_25519_AESGCM_SHA256 over
// WebSocket binary frames, with chunked NoiseTransportFrame reassembly.
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey,
  diffieHellman, generateKeyPairSync, randomBytes,
} from "node:crypto";

const MAX_CHUNK_PAYLOAD = 65489;
const MAX_TOTAL_CHUNKS = 256;
const TAG_LEN = 16;
const DH_LEN = 32;
const PROTOCOL_NAME = "Noise_XX_25519_AESGCM_SHA256";

// ---------- protobuf primitives (varint + length-delimited + skip) ----------

const U64 = (1n << 64n) - 1n;

function encodeVarint(value) {
  let v = typeof value === "bigint" ? value : BigInt(value ?? 0);
  if (v < 0n) v &= U64;
  const out = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return out;
}

function unsignedBigInt(value) {
  return typeof value === "bigint" && value < 0n ? value & U64 : BigInt(value ?? 0);
}
function signedBigInt(value) {
  const v = BigInt(value);
  return v >= (1n << 63n) ? v - (1n << 64n) : v;
}

class Writer {
  constructor() { this.parts = []; }
  key(field, wire) { this.parts.push(...encodeVarint((field << 3) | wire)); return this; }
  int(field, value) {
    if (value === 0 || value === 0n || value === false || value === undefined || value === null) return this;
    this.key(field, 0);
    this.parts.push(...encodeVarint(unsignedBigInt(value)));
    return this;
  }
  bool(field, value) { return this.int(field, value ? 1 : 0); }
  bytes(field, value) {
    if (!value || !value.length) return this;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this.key(field, 2);
    this.parts.push(...encodeVarint(buf.length));
    for (const byte of buf) this.parts.push(byte);
    return this;
  }
  string(field, value) { return this.bytes(field, Buffer.from(String(value), "utf8")); }
  message(field, inner) { return this.bytes(field, inner.done()); }
  done() { return Buffer.from(this.parts); }
}

function* readFields(buffer) {
  let offset = 0;
  const readVarint = () => {
    let value = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (offset >= buffer.length) throw new Error("protobuf: truncated varint");
      const byte = buffer[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
      shift += 7n;
    }
    throw new Error("protobuf: varint too long");
  };
  while (offset < buffer.length) {
    const key = readVarint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      yield [field, wire, readVarint(), Buffer.alloc(0)];
    } else if (wire === 2) {
      const length = Number(readVarint());
      if (offset + length > buffer.length) throw new Error("protobuf: truncated delimited field");
      const data = buffer.subarray(offset, offset + length);
      offset += length;
      yield [field, wire, 0n, data];
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) throw new Error("protobuf: truncated fixed64");
      offset += 8;
      yield [field, wire, 0n, buffer.subarray(offset - 8, offset)];
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) throw new Error("protobuf: truncated fixed32");
      offset += 4;
      yield [field, wire, 0n, buffer.subarray(offset - 4, offset)];
    } else {
      throw new Error(`protobuf: unsupported wire type ${wire}`);
    }
  }
}

// ---------- Noise XX ----------

const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
const hmacSha256 = (key, data) => createHmac("sha256", key).update(data).digest();

function hkdf2(chainingKey, inputKeyMaterial) {
  const temp = hmacSha256(chainingKey, inputKeyMaterial);
  const key1 = hmacSha256(temp, Buffer.from([1]));
  const key2 = hmacSha256(temp, Buffer.concat([key1, Buffer.from([2])]));
  return [key1, key2];
}

class CipherState {
  constructor(key) {
    this.key = key;
    this.nonce = 0n;
  }
  #iv() {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(this.nonce++, 4);
    return iv;
  }
  encrypt(ad, plaintext) {
    if (!this.key) return plaintext;
    const cipher = createCipheriv("aes-256-gcm", this.key, this.#iv());
    cipher.setAAD(ad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }
  decrypt(ad, ciphertext) {
    if (!this.key) return ciphertext;
    if (ciphertext.length < TAG_LEN) throw new Error("noise: ciphertext too short");
    const decipher = createDecipheriv("aes-256-gcm", this.key, this.#iv());
    decipher.setAAD(ad);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LEN));
    return Buffer.concat([
      decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_LEN)),
      decipher.final(),
    ]);
  }
}

function generateX25519() {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return {
    privateKey,
    publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"),
  };
}

function dh(privateKey, peerPublic) {
  if (peerPublic.length !== DH_LEN) throw new Error("noise: invalid peer public key length");
  const key = createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: peerPublic.toString("base64url") },
    format: "jwk",
  });
  const shared = diffieHellman({ privateKey, publicKey: key });
  if (shared.every((b) => b === 0)) throw new Error("noise: all-zero shared secret");
  return shared;
}

class SymmetricState {
  constructor() {
    const name = Buffer.alloc(32);
    name.write(PROTOCOL_NAME);
    this.h = name;
    this.ck = name;
    this.cipher = new CipherState();
    this.mixHash(Buffer.alloc(0));
  }
  mixHash(data) { this.h = sha256(this.h, data); }
  mixKey(ikm) {
    const [ck, key] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cipher = new CipherState(key);
  }
  encryptAndHash(plaintext) {
    const encrypted = this.cipher.encrypt(this.h, plaintext);
    this.mixHash(encrypted);
    return encrypted;
  }
  decryptAndHash(ciphertext) {
    const plaintext = this.cipher.decrypt(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }
}

export class NoiseXXInitiator {
  constructor() {
    this.state = new SymmetricState();
    this.ephemeral = generateX25519();
    this.remoteEphemeral = undefined;
  }
  writeMessage1() {
    this.state.mixHash(this.ephemeral.publicKey);
    this.state.encryptAndHash(Buffer.alloc(0));
    return this.ephemeral.publicKey;
  }
  readMessage2(message) {
    if (message.length < DH_LEN * 2 + TAG_LEN * 2) throw new Error("noise: handshake message 2 too short");
    this.remoteEphemeral = message.subarray(0, DH_LEN);
    this.state.mixHash(this.remoteEphemeral);
    this.state.mixKey(dh(this.ephemeral.privateKey, this.remoteEphemeral));
    const remoteStaticEnc = message.subarray(DH_LEN, DH_LEN * 2 + TAG_LEN);
    const remoteStatic = this.state.decryptAndHash(remoteStaticEnc);
    this.state.mixKey(dh(this.ephemeral.privateKey, remoteStatic));
    this.state.decryptAndHash(message.subarray(DH_LEN * 2 + TAG_LEN));
  }
  writeMessage3() {
    const staticKey = generateX25519();
    const encryptedStatic = this.state.encryptAndHash(staticKey.publicKey);
    this.state.mixKey(dh(staticKey.privateKey, this.remoteEphemeral));
    return Buffer.concat([encryptedStatic, this.state.encryptAndHash(Buffer.alloc(0))]);
  }
  split() {
    const [sendKey, recvKey] = hkdf2(this.state.ck, Buffer.alloc(0));
    return [new CipherState(sendKey), new CipherState(recvKey)];
  }
}

// ---------- gateway frames ----------

function encodeHeader(header) {
  return new Writer().string(1, header.key).string(2, header.value).done();
}

function decodeHeaders(list) {
  return list.map((raw) => {
    const header = { key: "", value: "" };
    for (const [field, , , bytes] of readFields(raw)) {
      if (field === 1) header.key = bytes.toString("utf8");
      else if (field === 2) header.value = bytes.toString("utf8");
    }
    return header;
  });
}

function decodeServiceFrame(data) {
  let streamId = 0;
  let frame;
  for (const [field, , value, bytes] of readFields(data)) {
    if (field === 1) streamId = Number(signedBigInt(value));
    else if (field === 3) {
      let status = 0;
      let end = false;
      const headerBytes = [];
      let body = Buffer.alloc(0);
      for (const [f, , v, b] of readFields(bytes)) {
        if (f === 1) status = Number(signedBigInt(v));
        else if (f === 2) headerBytes.push(b);
        else if (f === 3) body = b;
        else if (f === 4) end = v !== 0n;
      }
      frame = { kind: "response", streamId: 0, status, headers: decodeHeaders(headerBytes), data: body, end };
    } else if (field === 4) {
      let end = false;
      let body = Buffer.alloc(0);
      for (const [f, , v, b] of readFields(bytes)) {
        if (f === 1) body = b;
        else if (f === 2) end = v !== 0n;
      }
      frame = { kind: "body_chunk", streamId: 0, data: body, end };
    } else if (field === 5) {
      let code = 0;
      let reason = "";
      for (const [f, , v, b] of readFields(bytes)) {
        if (f === 1) code = Number(signedBigInt(v));
        else if (f === 2) reason = b.toString("utf8");
      }
      frame = { kind: "reset", streamId: 0, code, reason };
    }
  }
  if (frame) frame.streamId = streamId;
  return frame;
}

export class NoiseChannel {
  constructor(sendCipher, recvCipher) {
    this.sendCipher = sendCipher;
    this.recvCipher = recvCipher;
    this.nextStreamId = 1;
    this.partial = new Map(); // chunk_id string -> { total, chunks: Map<number, Buffer>, at }
  }

  /** Encode a daemon ServiceRequest into encrypted WebSocket frames. */
  #wrapRequest(serviceFrameBytes) {
    const request = new Writer();
    // service = daemon (0) is the protobuf default and is omitted.
    request.bytes(2, serviceFrameBytes);
    const payload = request.done();
    const total = Math.max(1, Math.ceil(payload.length / MAX_CHUNK_PAYLOAD));
    if (total > MAX_TOTAL_CHUNKS) throw new Error(`Muse message too large (${payload.length} bytes)`);
    const chunkId = randomBytes(8).readBigInt64BE(0);
    const frames = [];
    for (let i = 0; i < total; i++) {
      const frame = new Writer();
      frame.int(1, unsignedBigInt(chunkId));
      if (i) frame.int(2, i);
      frame.int(3, total);
      frame.bytes(4, payload.subarray(i * MAX_CHUNK_PAYLOAD, (i + 1) * MAX_CHUNK_PAYLOAD));
      frames.push(this.sendCipher.encrypt(Buffer.alloc(0), frame.done()));
    }
    return frames;
  }

  request(verb, path, body = Buffer.alloc(0), headers = [], end = true) {
    const streamId = this.nextStreamId++;
    const req = new Writer().string(1, verb).string(2, path);
    for (const header of headers) req.bytes(3, encodeHeader(header));
    if (body?.length) req.bytes(4, body);
    req.bool(5, end);
    const serviceFrame = new Writer().int(1, streamId).message(2, req).done();
    return { streamId, frames: this.#wrapRequest(serviceFrame) };
  }

  bodyChunk(streamId, data, end = false) {
    const chunk = new Writer().bytes(1, data).bool(2, end).done();
    return this.#wrapRequest(new Writer().int(1, streamId).message(4, chunk).done());
  }

  reset(streamId, reason = "cancelled") {
    const reset = new Writer().int(1, 1).string(2, reason).done();
    return this.#wrapRequest(new Writer().int(1, streamId).message(5, reset).done());
  }

  /** Decrypt one WebSocket binary frame; returns a complete ServiceFrame or undefined for a partial chunk. */
  decryptFrame(ciphertext) {
    const plain = this.recvCipher.decrypt(Buffer.alloc(0), ciphertext);
    let chunkId = 0n;
    let index = 0;
    let total = 1;
    let payload = Buffer.alloc(0);
    for (const [field, , value, bytes] of readFields(plain)) {
      if (field === 1) chunkId = value;
      else if (field === 2) index = Number(value);
      else if (field === 3) total = Number(value);
      else if (field === 4) payload = bytes;
    }
    if (total < 1 || total > MAX_TOTAL_CHUNKS || index >= total || index < 0) throw new Error("noise: invalid chunk header");
    let complete = payload;
    if (total > 1) {
      const now = Date.now();
      for (const [id, entry] of this.partial) if (now - entry.at > 60_000) this.partial.delete(id);
      const key = chunkId.toString();
      const entry = this.partial.get(key) ?? { total, chunks: new Map(), at: now };
      entry.total = total;
      entry.chunks.set(index, Buffer.from(payload));
      this.partial.set(key, entry);
      if (entry.chunks.size < entry.total) return undefined;
      this.partial.delete(key);
      const pieces = [];
      for (let i = 0; i < entry.total; i++) {
        const part = entry.chunks.get(i);
        if (!part) return undefined;
        pieces.push(part);
      }
      complete = Buffer.concat(pieces);
    }
    let serviceFrameBytes = Buffer.alloc(0);
    for (const [field, , , bytes] of readFields(complete)) {
      if (field === 1) serviceFrameBytes = bytes;
    }
    if (!serviceFrameBytes.length) throw new Error("noise: empty ServiceResponse");
    return decodeServiceFrame(serviceFrameBytes);
  }
}
