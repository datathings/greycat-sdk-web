import type { Reader } from './io.js';

// Decoders of the values of an Array or a Table column that GreyCat writes as columns (layout 2): the values set, in
// pages of 1024, each an integer column, or a float column for floats. The core writes them in core/src/column.c.
//
// A value is 64 bits, held as two 32-bit halves: value `i` of a `Uint32Array` is its low half at `2 * i` and its high
// half at `2 * i + 1`, which a `Float64Array` or a `BigUint64Array` over the same bytes reads as one value.
//
// Integers: frame of reference (vi64 min, u8 width, the offsets `value - min` packed on `width` bits; with bit 0x80 of
// the width set, a vu64 divisor follows and the offsets are packed divided by it), deltas (vi64 first value, then the
// deltas by frame of reference), runs (vu32 runs, their lengths - 1 then their values by frame of reference) or runs
// of deltas (vi64 first value, then the deltas by runs).
// Floats: ALP (u8 exponent e, vu32 exceptions, vi64 min, u8 width, the packed `round(x * 10^e) - min`, then the u16
// position of each exception and its 64 bits), ALP-RD (u8 right bits, u8 code bits, u8 dictionary length, the u16
// left parts of the dictionary, vu32 exceptions, the packed right parts, the packed codes, then the u16 position of each
// exception and its u16 left part), XOR coding (Gorilla) or runs (vu32 runs, their lengths - 1 by frame of reference,
// then their values as a float column without runs).
//
// Below 64 values, values are packed one after the other from the lowest bit. From 64 values they are packed in 8
// lanes: value `i` is row `i / 8` of lane `i % 8`, each lane is a stream of 64-bit words, and word `j` of the 8 lanes
// is stored contiguously.

/** Values of a page: each page is a column of its own. */
const PAGE = 1024;
/** The most values of one column. */
const COLUMN_MAX = 4096;
/** From this many values a column packs into lanes. */
const LANES_MIN = 64;
const LANES = 8;
/** Set in the width byte of a frame of reference whose offsets are packed divided by a common divisor. */
const FOR_GCD = 0x80;
const ALP_MAX_E = 16;
const ALP_MAX_WIDTH = 52;
/** The most bits of the left part of an ALP-RD value. */
const RD_MAX_LEFT = 16;
const P10 = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16];

const INT_FOR = 0;
const INT_DELTA = 1;
const INT_RUNS = 2;
const INT_DELTA_RUNS = 3;

const FLOAT_XOR = 0;
const FLOAT_ALP = 1;
const FLOAT_RUNS = 2;
const FLOAT_RD = 3;

const TWO_32 = 4294967296;

if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) {
  throw new Error('the column decoders assume a little-endian host');
}

/** Zero words past the copy of a packed block: the word after a value's last bit is read too, in its lane. */
const PAD_WORDS = 40;
/** The most bits a value takes in an XOR coded stream: 2 control bits, 12 of header, 64 significant. */
const XOR_MAX_BITS = 78;

// The 64-bit value the helpers below compute, as its two halves.
let lo = 0;
let hi = 0;

function malformed(): never {
  throw new Error('malformed column');
}

/** Room for `n` values. */
function values(n: number): Uint32Array {
  return new Uint32Array(new ArrayBuffer(n * 8));
}

/** The bytes of `b` as little-endian 32-bit words, followed by PAD_WORDS zero words. */
function words(b: Uint8Array): Uint32Array {
  const u = new Uint32Array(Math.ceil(b.length / 4) + PAD_WORDS);
  new Uint8Array(u.buffer).set(b);
  return u;
}

/** Adds `alo`, `ahi` to the value, modulo 2^64. */
function add(alo: number, ahi: number): void {
  const l = lo + alo;
  lo = l >>> 0;
  hi = (hi + ahi + (l >= TWO_32 ? 1 : 0)) >>> 0;
}

/** Multiplies the value by `blo`, `bhi`, modulo 2^64. */
function mul(blo: number, bhi: number): void {
  const a0 = lo & 0xffff;
  const a1 = lo >>> 16;
  const b0 = blo & 0xffff;
  const b1 = blo >>> 16;
  const mid = a0 * b1 + a1 * b0;
  const low = a0 * b0 + (mid % 65536) * 65536;
  const high = a1 * b1 + Math.floor(mid / 65536) + Math.floor(low / TWO_32);
  const nhi = (high + Math.imul(lo, bhi) + Math.imul(hi, blo)) >>> 0;
  lo = low >>> 0;
  hi = nhi;
}

/** Sets the value to the integer `x`, a number or a bigint, modulo 2^64. */
function set(x: number | bigint): void {
  if (typeof x === 'number') {
    const h = Math.floor(x / TWO_32);
    lo = (x - h * TWO_32) >>> 0;
    hi = h >>> 0;
    return;
  }
  const u = BigInt.asUintN(64, x);
  lo = Number(u & 0xffffffffn);
  hi = Number(u >> 32n);
}

/** Bytes of `n` values packed on `width` bits. */
function packedLen(n: number, width: number): number {
  if (width === 0) {
    return 0;
  }
  if (n < LANES_MIN) {
    return Math.ceil((n * width) / 8);
  }
  return Math.ceil((Math.ceil(n / LANES) * width) / 64) * LANES * 8;
}

/** Unpacks the `n` values of `width` (0..64) bits packed at `b` into values `o`.. of `out`. */
function unpack(b: Uint8Array, n: number, width: number, out: Uint32Array, o: number): void {
  if (width === 0) {
    out.fill(0, 2 * o, 2 * (o + n));
    return;
  }
  const u = words(b);
  const loMask = width >= 32 ? 0xffffffff : 2 ** width - 1;
  const hiMask = width >= 64 ? 0xffffffff : width > 32 ? 2 ** (width - 32) - 1 : 0;
  const tight = n < LANES_MIN;
  for (let i = 0; i < n; i++) {
    // tight: one stream of words; in lanes: word k of lane l is word (k / 2) * 16 + l * 2 + k % 2
    let a: number;
    let c: number;
    let d: number;
    let s: number;
    if (tight) {
      const p = i * width;
      const k = p >>> 5;
      s = p & 31;
      a = u[k];
      c = u[k + 1];
      d = u[k + 2];
    } else {
      const p = (i >>> 3) * width;
      const k = p >>> 5;
      const l2 = (i & 7) << 1;
      s = p & 31;
      a = u[((k >>> 1) << 4) + l2 + (k & 1)];
      c = u[(((k + 1) >>> 1) << 4) + l2 + ((k + 1) & 1)];
      d = u[(((k + 2) >>> 1) << 4) + l2 + ((k + 2) & 1)];
    }
    const j = 2 * (o + i);
    if (s === 0) {
      out[j] = a & loMask;
      out[j + 1] = c & hiMask;
    } else {
      out[j] = ((a >>> s) | (c << (32 - s))) & loMask;
      out[j + 1] = ((c >>> s) | (d << (32 - s))) & hiMask;
    }
  }
}

/** Reads `n` integers by frame of reference into values `o`.. of `out`. */
function readFor(r: Reader, n: number, out: Uint32Array, o: number): void {
  set(r.read_vi64());
  const mlo = lo;
  const mhi = hi;
  let width = r.read_u8();
  let glo = 1;
  let ghi = 0;
  if ((width & FOR_GCD) !== 0) {
    width &= ~FOR_GCD;
    set(r.read_vu64());
    glo = lo;
    ghi = hi;
    if ((ghi === 0 && glo < 2) || width === 0) {
      malformed();
    }
  }
  if (width > 64) {
    malformed();
  }
  unpack(r.takeView(packedLen(n, width)), n, width, out, o);
  const gcd = glo !== 1 || ghi !== 0;
  if (!gcd && mlo === 0 && mhi === 0) {
    return;
  }
  for (let j = 2 * o; j < 2 * (o + n); j += 2) {
    if (gcd) {
      lo = out[j];
      hi = out[j + 1];
      mul(glo, ghi);
      add(mlo, mhi);
      out[j] = lo;
      out[j + 1] = hi;
    } else {
      // the typed array keeps the low 32 bits of each sum
      const l = out[j] + mlo;
      out[j] = l;
      out[j + 1] = out[j + 1] + mhi + (l >= TWO_32 ? 1 : 0);
    }
  }
}

/** Writes the `nb` runs, of values `vals` and lengths - 1 `lens`, to values `o`.. of `out`, which they fill to `n`. */
function fillRuns(vals: Uint32Array, lens: Uint32Array, nb: number, n: number, out: Uint32Array, o: number): void {
  let total = 0;
  for (let k = 0; k < nb; k++) {
    if (lens[2 * k + 1] !== 0 || lens[2 * k] >= n) {
      malformed();
    }
    total += lens[2 * k] + 1;
  }
  if (total !== n) {
    malformed();
  }
  let i = o;
  for (let k = 0; k < nb; k++) {
    const vlo = vals[2 * k];
    const vhi = vals[2 * k + 1];
    for (let j = 0; j <= lens[2 * k]; j++, i++) {
      out[2 * i] = vlo;
      out[2 * i + 1] = vhi;
    }
  }
}

/** Turns the deltas in values `o + 1`.. `o + n - 1` of `out` into the values they lead to from value `o`. */
function sumDeltas(out: Uint32Array, o: number, n: number): void {
  let l = out[2 * o];
  let h = out[2 * o + 1];
  for (let j = 2 * (o + 1); j < 2 * (o + n); j += 2) {
    const sum = l + out[j];
    l = sum >>> 0;
    h = (h + out[j + 1] + (sum >= TWO_32 ? 1 : 0)) >>> 0;
    out[j] = l;
    out[j + 1] = h;
  }
}

/** Reads a column of `n` integers into values `o`.. of `out`. */
function readInts(r: Reader, n: number, out: Uint32Array, o: number): void {
  if (n === 0 || n > COLUMN_MAX) {
    malformed();
  }
  const codec = r.read_u8();
  if (codec === INT_FOR) {
    readFor(r, n, out, o);
  } else if (codec === INT_DELTA) {
    if (n < 2) {
      malformed();
    }
    set(r.read_vi64());
    const flo = lo;
    const fhi = hi;
    readFor(r, n - 1, out, o + 1);
    out[2 * o] = flo;
    out[2 * o + 1] = fhi;
    sumDeltas(out, o, n);
  } else if (codec === INT_RUNS || codec === INT_DELTA_RUNS) {
    const deltas = codec === INT_DELTA_RUNS;
    let flo = 0;
    let fhi = 0;
    if (deltas) {
      if (n < 3) {
        malformed();
      }
      set(r.read_vi64());
      flo = lo;
      fhi = hi;
    }
    // runs of deltas cover the n - 1 deltas
    const covered = deltas ? n - 1 : n;
    const nb = r.read_vu32();
    if (nb === 0 || nb > covered) {
      malformed();
    }
    const lens = values(nb);
    const vals = values(nb);
    readFor(r, nb, lens, 0);
    readFor(r, nb, vals, 0);
    fillRuns(vals, lens, nb, covered, out, deltas ? o + 1 : o);
    if (deltas) {
      out[2 * o] = flo;
      out[2 * o + 1] = fhi;
      sumDeltas(out, o, n);
    }
  } else {
    malformed();
  }
}

/** Reads `n` floats by ALP into values `o`.. of `out`. */
function readAlp(r: Reader, n: number, out: Uint32Array, o: number): void {
  const e = r.read_u8();
  const nbExc = r.read_vu32();
  const min = Number(r.read_vi64());
  const width = r.read_u8();
  if (e > ALP_MAX_E || width > ALP_MAX_WIDTH || nbExc > n) {
    malformed();
  }
  unpack(r.takeView(packedLen(n, width)), n, width, out, o);
  // min + d is an integer of magnitude below 2^51: exact as a double, then divided as the core does
  const f = new Float64Array(out.buffer, out.byteOffset + o * 8, n);
  const p10 = P10[e];
  for (let i = 0; i < n; i++) {
    f[i] = (min + (out[2 * (o + i)] + out[2 * (o + i) + 1] * TWO_32)) / p10;
  }
  const exc = r.takeView(nbExc * 10);
  const v = new DataView(exc.buffer, exc.byteOffset, exc.byteLength);
  for (let k = 0; k < nbExc; k++) {
    const pos = v.getUint16(k * 2, true);
    if (pos >= n) {
      malformed();
    }
    out[2 * (o + pos)] = v.getUint32(nbExc * 2 + k * 8, true);
    out[2 * (o + pos) + 1] = v.getUint32(nbExc * 2 + k * 8 + 4, true);
  }
}

/**
 * Reads `n` floats by ALP-RD into values `o`.. of `out`: each value is its right part, of `right` bits, below its left
 * part, the entry of the dictionary its code names, or for an exception a left part of its own.
 */
function readRd(r: Reader, n: number, out: Uint32Array, o: number): void {
  const right = r.read_u8();
  const codeBits = r.read_u8();
  const dictLen = r.read_u8();
  if (right < 64 - RD_MAX_LEFT || right > 63 || codeBits > 3 || dictLen === 0 || dictLen > 1 << codeBits) {
    malformed();
  }
  // right is 48 or more: a left part lies in the high half, shifted by right - 32; a code past the dictionary reads 0
  const sh = right - 32;
  const dict = r.takeView(dictLen * 2);
  const table = new Uint32Array(1 << codeBits);
  for (let t = 0; t < dictLen; t++) {
    table[t] = (dict[2 * t] | (dict[2 * t + 1] << 8)) << sh;
  }
  const nbExc = r.read_vu32();
  if (nbExc > n) {
    malformed();
  }
  unpack(r.takeView(packedLen(n, right)), n, right, out, o);
  const codes = values(n);
  unpack(r.takeView(packedLen(n, codeBits)), n, codeBits, codes, 0);
  for (let i = 0; i < n; i++) {
    out[2 * (o + i) + 1] |= table[codes[2 * i]];
  }
  const exc = r.takeView(nbExc * 4);
  const v = new DataView(exc.buffer, exc.byteOffset, exc.byteLength);
  const rightMask = 2 ** sh - 1;
  for (let k = 0; k < nbExc; k++) {
    const pos = v.getUint16(k * 2, true);
    if (pos >= n) {
      malformed();
    }
    const j = 2 * (o + pos) + 1;
    out[j] = (out[j] & rightMask) | (v.getUint16(nbExc * 2 + k * 2, true) << sh);
  }
}

/**
 * Reads `n` floats coded by XOR (Gorilla) into values `o`.. of `out`: per value one bit 0 (the previous value again),
 * or the bits 1, 0 then the significant bits of its xor with the previous value within the previous window, or the
 * bits 1, 1, 6 bits of length - 1, 6 bits of leading zeros, then the significant bits. Every field fills the stream
 * from its lowest bit.
 */
function readXor(r: Reader, n: number, out: Uint32Array, o: number): void {
  const rest = r.peekView();
  const len = Math.min(rest.length, Math.ceil((n * XOR_MAX_BITS) / 8));
  const u = words(rest.subarray(0, len));
  const bits = len * 8;
  let pos = 0;
  // the previous value, and the window of the significant bits: their number, the trailing zeros, the masks of the
  // low and the high word of a value of `sig` bits
  let plo = 0;
  let phi = 0;
  let sig = 0;
  let tz = 0;
  let loMask = 0;
  let hiMask = 0;
  for (let j = 2 * o; j < 2 * (o + n); j += 2) {
    if (pos + 1 > bits) {
      malformed();
    }
    let k = pos >>> 5;
    let s = pos & 31;
    // 14 bits from pos: the control bits, then the header when there is one (a shift by 32 would not shift at all)
    const head = s === 0 ? u[k] : (u[k] >>> s) | (u[k + 1] << (32 - s));
    if ((head & 1) !== 0) {
      if (pos + 2 > bits) {
        malformed();
      }
      pos += 2;
      if ((head & 2) !== 0) {
        if (pos + 12 > bits) {
          malformed();
        }
        pos += 12;
        sig = ((head >>> 2) & 63) + 1;
        const lz = (head >>> 8) & 63;
        if (sig + lz > 64) {
          malformed();
        }
        tz = 64 - sig - lz;
        loMask = sig >= 32 ? -1 : 2 ** sig - 1;
        hiMask = sig >= 64 ? -1 : sig > 32 ? 2 ** (sig - 32) - 1 : 0;
      }
      if (pos + sig > bits) {
        malformed();
      }
      k = pos >>> 5;
      s = pos & 31;
      let vl: number;
      let vh: number;
      if (s === 0) {
        vl = u[k];
        vh = u[k + 1];
      } else {
        vl = (u[k] >>> s) | (u[k + 1] << (32 - s));
        vh = (u[k + 1] >>> s) | (u[k + 2] << (32 - s));
      }
      vl &= loMask;
      vh &= hiMask;
      if (tz >= 32) {
        vh = vl << (tz - 32);
        vl = 0;
      } else if (tz > 0) {
        vh = (vh << tz) | (vl >>> (32 - tz));
        vl <<= tz;
      }
      pos += sig;
      plo ^= vl;
      phi ^= vh;
    } else {
      pos += 1;
    }
    out[j] = plo;
    out[j + 1] = phi;
  }
  r.takeView(Math.ceil(pos / 8));
}

/** Reads a float column without runs into values `o`.. of `out`. */
function readFloatsFlat(r: Reader, n: number, out: Uint32Array, o: number): void {
  const codec = r.read_u8();
  if (codec === FLOAT_ALP) {
    readAlp(r, n, out, o);
  } else if (codec === FLOAT_RD) {
    readRd(r, n, out, o);
  } else if (codec === FLOAT_XOR) {
    readXor(r, n, out, o);
  } else {
    malformed();
  }
}

/** Reads a column of `n` floats into values `o`.. of `out`. */
function readFloats(r: Reader, n: number, out: Uint32Array, o: number): void {
  if (n === 0 || n > COLUMN_MAX) {
    malformed();
  }
  if (r.peekView()[0] !== FLOAT_RUNS) {
    readFloatsFlat(r, n, out, o);
    return;
  }
  r.read_u8();
  const nb = r.read_vu32();
  if (nb === 0 || nb > n) {
    malformed();
  }
  const lens = values(nb);
  const vals = values(nb);
  readFor(r, nb, lens, 0);
  readFloatsFlat(r, nb, vals, 0);
  fillRuns(vals, lens, nb, n, out, o);
}

/**
 * Reads the `n` values of a column written in pages, as floats when `floats`, else as integers: value `i` is the low
 * half `2 * i` and the high half `2 * i + 1` of the result. Throws on a truncated or malformed column.
 */
export function readColumnPages(r: Reader, n: number, floats: boolean): Uint32Array {
  if (n === 0) {
    malformed();
  }
  const out = values(n);
  for (let off = 0; off < n; off += PAGE) {
    const len = Math.min(PAGE, n - off);
    if (floats) {
      readFloats(r, len, out, off);
    } else {
      readInts(r, len, out, off);
    }
  }
  return out;
}

/** The signed integer of halves `l`, `h`: a number when it is a safe integer, else a bigint. */
export function columnInt(l: number, h: number): number | bigint {
  const x = (h | 0) * TWO_32 + l;
  if (Number.isSafeInteger(x)) {
    return x;
  }
  return BigInt.asIntN(64, (BigInt(h) << 32n) | BigInt(l));
}
