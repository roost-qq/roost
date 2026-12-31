// SPDX-License-Identifier: MPL-2.0
/** Pure TypeScript streaming SHA-256 (FIPS 180-4) with zero Node imports (L1). */
const INITIAL = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));
function compressBlock(state: Uint32Array, block: Uint8Array, offset: number, w: Uint32Array): void {
  const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
  for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
  for (let i = 16; i < 64; i += 1) {
    const x = w[i - 15]!;
    const y = w[i - 2]!;
    w[i] = (w[i - 16]! + (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) + w[i - 7]! + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10))) >>> 0;
  }
  let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
  for (let i = 0; i < 64; i += 1) {
    const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0]! + a) >>> 0; state[1] = (state[1]! + b) >>> 0; state[2] = (state[2]! + c) >>> 0; state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0; state[5] = (state[5]! + f) >>> 0; state[6] = (state[6]! + g) >>> 0; state[7] = (state[7]! + h) >>> 0;
}
/** Incremental SHA-256 hasher; `digestHex()` is non-destructive and idempotent. */
export class Sha256 {
  private state = new Uint32Array(INITIAL);
  private buffer = new Uint8Array(64);
  private buffered = 0;
  private totalBytes = 0;
  private scratch = new Uint32Array(64);
  update(chunk: Uint8Array): this {
    if (!(chunk instanceof Uint8Array)) throw new TypeError("sha256: chunk must be Uint8Array");
    this.totalBytes += chunk.byteLength;
    let pos = 0;
    if (this.buffered > 0) {
      const take = Math.min(64 - this.buffered, chunk.byteLength);
      this.buffer.set(chunk.subarray(0, take), this.buffered);
      this.buffered += take;
      pos += take;
      if (this.buffered === 64) {
        compressBlock(this.state, this.buffer, 0, this.scratch);
        this.buffered = 0;
      }
    }
    while (pos + 64 <= chunk.byteLength) { compressBlock(this.state, chunk, pos, this.scratch); pos += 64; }
    if (pos < chunk.byteLength) { this.buffer.set(chunk.subarray(pos), 0); this.buffered = chunk.byteLength - pos; }
    return this;
  }
  digestHex(): string {
    const state = new Uint32Array(this.state);
    const tail = new Uint8Array(this.buffered < 56 ? 64 : 128);
    tail.set(this.buffer.subarray(0, this.buffered), 0);
    tail[this.buffered] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.byteLength - 8, Math.floor(this.totalBytes / 0x20000000) >>> 0, false);
    view.setUint32(tail.byteLength - 4, (this.totalBytes << 3) >>> 0, false);
    const w = new Uint32Array(64);
    for (let offset = 0; offset < tail.byteLength; offset += 64) compressBlock(state, tail, offset, w);
    let hex = "";
    for (const word of state) for (let s = 28; s >= 0; s -= 4) hex += (word >>> s & 0xf).toString(16);
    return hex;
  }
}
