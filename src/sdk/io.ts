import { PrimitiveType, primitiveType, type IPrimitiveLoader, type Value } from './types.js';
import { GCObject, GCEnum } from './GCObject.js';
import { AbiPrecision, F64_DIVIDERS, Abi, type AbiType, type AbiFunction } from './abi.js';
import { gcreg } from './registry.js';
import { columnInt, readColumnPages } from './column.js';
const deserialize_error: IPrimitiveLoader = () => {
  throw new Error(`invalid primitive type`);
};

function assert_buffer_has_enough_bytes(expr: boolean) {
  if (!expr) {
    throw new Error(`buffer overflow, not enough bytes`);
  }
}

/**
 * Little-endian cursor over an array of bytes
 */
export class Reader {
  protected readonly _buf: Uint8Array;
  protected _curr = 0;
  protected _view: DataView;
  readonly txt: TextDecoder;

  constructor(buf = new ArrayBuffer(4096)) {
    this._buf = new Uint8Array(buf);
    // see https://v8.dev/blog/dataview if you don't trust me on using DataView rather than manual LE reads on _buf
    this._view = new DataView(buf);
    this.txt = new TextDecoder('utf-8');
  }

  get is_empty(): boolean {
    return this._curr >= this._buf.byteLength;
  }

  read_vu32(): number {
    assert_buffer_has_enough_bytes(this._curr + 1 <= this._buf.byteLength);
    let header = this._buf[this._curr];
    let value = header & 0x7f;
    if (!(header & 0x80)) {
      this._curr += 1;
      return value;
    }
    header = this._buf[this._curr + 1];
    value |= (header & 0x7f) << 7;
    if (!(header & 0x80)) {
      this._curr += 2;
      return value;
    }
    header = this._buf[this._curr + 2];
    value |= (header & 0x7f) << 14;
    if (!(header & 0x80)) {
      this._curr += 3;
      return value;
    }
    header = this._buf[this._curr + 3];
    value |= (header & 0x7f) << 21;
    if (!(header & 0x80)) {
      this._curr += 4;
      return value;
    }
    header = this._buf[this._curr + 4];
    value |= header << 28;
    this._curr += 5;
    return value;
  }

  read_vi64(): bigint | number {
    const u = this._read_varint_u53();
    if (typeof u === 'number') {
      // zigzag, in float space: even -> u / 2, odd -> -(u + 1) / 2
      const odd = u % 2;
      const half = (u - odd) / 2;
      return odd ? -(half + 1) : half;
    }
    // unsigned -> signed
    const v = (u >> 1n) ^ -(u & 1n);
    // lets try to keep it simple if the value is within JavaScript's number range
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
  }

  /**
   * Reads a varint as a `number` while the value stays under 2^53, falling back
   * to {@link _read_varint_u64} beyond that.
   *
   * Roughly 87% of the varints in a payload are a single byte, and the BigInt
   * path allocates to decode values in 0..127. Staying in float space is exact
   * up to 2^53, which is where this stops.
   */
  private _read_varint_u53(): number | bigint {
    assert_buffer_has_enough_bytes(this._curr + 1 <= this._buf.byteLength);
    const b = this._buf;
    const p = this._curr;
    let c = b[p];
    if (!(c & 0x80)) {
      this._curr = p + 1;
      return c;
    }
    let lo = c & 0x7f;
    c = b[p + 1];
    lo |= (c & 0x7f) << 7;
    if (!(c & 0x80)) {
      this._curr = p + 2;
      return lo;
    }
    c = b[p + 2];
    lo |= (c & 0x7f) << 14;
    if (!(c & 0x80)) {
      this._curr = p + 3;
      return lo;
    }
    c = b[p + 3];
    // bit 28 would land on the sign bit of an i32, so settle `lo` as unsigned here
    lo = (lo | ((c & 0x7f) << 21)) >>> 0;
    if (!(c & 0x80)) {
      this._curr = p + 4;
      return lo;
    }
    // past 28 bits the shifts no longer fit an i32: accumulate the high half
    // separately and combine by multiplication, which is exact under 2^53
    c = b[p + 4];
    let hi = c & 0x7f;
    if (!(c & 0x80)) {
      this._curr = p + 5;
      return lo + hi * 0x10000000;
    }
    c = b[p + 5];
    hi |= (c & 0x7f) << 7;
    if (!(c & 0x80)) {
      this._curr = p + 6;
      return lo + hi * 0x10000000;
    }
    c = b[p + 6];
    hi |= (c & 0x7f) << 14;
    if (!(c & 0x80)) {
      this._curr = p + 7;
      return lo + hi * 0x10000000;
    }
    c = b[p + 7];
    hi |= (c & 0x7f) << 21;
    if (!(c & 0x80)) {
      // This byte can carry the value past 2^53, where the multiply below stops
      // being exact. `hi < 2^25` is that limit: anything under it leaves room
      // for all 28 bits of `lo`. Worth the extra step because an epoch in
      // microseconds needs 51 bits, 52 once zigzagged, so every `core::time`
      // lands here rather than in the seven-byte case above.
      if (hi < 0x2000000) {
        this._curr = p + 8;
        return lo + hi * 0x10000000;
      }
      return this._read_varint_u64();
    }
    // 57 bits or more: exactness needs BigInt. `this._curr` is still untouched,
    // so the slow path re-reads the varint from its first byte.
    return this._read_varint_u64();
  }

  read_vi64_bigint(): bigint {
    const v = this._read_varint_u64();
    // unsigned -> signed
    return (v >> 1n) ^ -(v & 1n);
  }

  read_vu64(): bigint | number {
    const v = this._read_varint_u53();
    if (typeof v === 'number') {
      return v;
    }
    // lets try to keep it simple if the value is within JavaScript's number range
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
  }

  read_vu64_bigint(): bigint {
    return this._read_varint_u64();
  }

  read_u8(): number {
    assert_buffer_has_enough_bytes(this._curr + 1 <= this._buf.byteLength);
    const v = this._view.getUint8(this._curr);
    this._curr += 1;
    return v;
  }

  read_i8(): number {
    assert_buffer_has_enough_bytes(this._curr + 1 <= this._buf.byteLength);
    const v = this._view.getInt8(this._curr);
    this._curr += 1;
    return v;
  }

  decompress(byteLength: number) {
    const buffer = new ArrayBuffer(byteLength);
    const values = new BigUint64Array(buffer);

    const bit = { pos: 0 };
    let previous_decoding = 0n;
    let lz = 0;
    let tz = 0;
    let significant_bits = 0;
    let xor = 0n;

    for (let i = 0; i < values.length; i++) {
      let num_i = this._read_bit(bit);
      if (num_i === 1) {
        num_i = this._read_bit(bit);
        if (num_i === 1) {
          lz = this._read_6bits_i32(bit);
          significant_bits = this._read_6bits_i32(bit) + 1;
          tz = 64 - significant_bits - lz;
        }
        const num_u64 = this._read_xbit_u64(bit, significant_bits) << BigInt(tz);
        xor = previous_decoding ^ num_u64;
        values[i] = xor;
        previous_decoding = xor;
      } else {
        values[i] = previous_decoding;
      }
    }

    return buffer;
  }

  read_u16(): number {
    assert_buffer_has_enough_bytes(this._curr + 2 <= this._buf.byteLength);
    const v = this._view.getUint16(this._curr, true);
    this._curr += 2;
    return v;
  }

  read_u32(): number {
    assert_buffer_has_enough_bytes(this._curr + 4 <= this._buf.byteLength);
    const v = this._view.getUint32(this._curr, true);
    this._curr += 4;
    return v;
  }

  read_i32(): number {
    assert_buffer_has_enough_bytes(this._curr + 4 <= this._buf.byteLength);
    const v = this._view.getInt32(this._curr, true);
    this._curr += 4;
    return v;
  }

  read_u64(): bigint {
    assert_buffer_has_enough_bytes(this._curr + 8 <= this._buf.byteLength);
    const v = this._view.getBigUint64(this._curr, true);
    this._curr += 8;
    return v;
  }

  read_u64_number(): bigint | number {
    assert_buffer_has_enough_bytes(this._curr + 8 <= this._buf.byteLength);
    const v = this._view.getBigUint64(this._curr, true);
    this._curr += 8;
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
  }

  read_i64(): bigint {
    assert_buffer_has_enough_bytes(this._curr + 8 <= this._buf.byteLength);
    const v = this._view.getBigInt64(this._curr, true);
    this._curr += 8;
    return v;
  }

  read_i64_number(): bigint | number {
    assert_buffer_has_enough_bytes(this._curr + 8 <= this._buf.byteLength);
    const v = this._view.getBigInt64(this._curr, true);
    this._curr += 8;
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
  }

  read_f32(): number {
    assert_buffer_has_enough_bytes(this._curr + 4 <= this._buf.byteLength);
    const v = this._view.getFloat32(this._curr, true);
    this._curr += 4;
    return v;
  }

  read_f64(): number {
    assert_buffer_has_enough_bytes(this._curr + 8 <= this._buf.byteLength);
    const v = this._view.getFloat64(this._curr, true);
    this._curr += 8;
    return v;
  }

  read_pf64(precision: AbiPrecision): number {
    if (precision === AbiPrecision.p_0) {
      return this.read_f64();
    }
    return Number(this.read_vu64_bigint()) / F64_DIVIDERS[precision];
  }

  /**
   * Decodes UTF-8 strings
   */
  read_string(len: number): string {
    // decode() copies into a string straight away, so the view never escapes.
    return this.txt.decode(this.takeView(len));
  }

  /**
   * Consumes `n` bytes and returns them as a **copy**, safe to retain past the
   * lifetime of the reader's buffer. Prefer {@link takeView} when the bytes are
   * read and discarded.
   */
  take(n: number): Uint8Array {
    return this.takeView(n).slice();
  }

  /**
   * Consumes `n` bytes and returns them as a view **aliasing** the reader's
   * buffer. No allocation, no copy. The caller must not retain the result, nor
   * write through it.
   */
  takeView(n: number): Uint8Array {
    assert_buffer_has_enough_bytes(this._curr + n <= this._buf.byteLength);
    const v = this._buf.subarray(this._curr, this._curr + n);
    this._curr += n;
    return v;
  }

  /**
   * Returns the bytes left to read as a view **aliasing** the reader's buffer,
   * without consuming them. The caller must not retain the result, nor write
   * through it.
   */
  peekView(): Uint8Array {
    return this._buf.subarray(this._curr);
  }

  private _read_varint_u64(): bigint {
    assert_buffer_has_enough_bytes(this._curr + 1 <= this._buf.byteLength);
    let header = BigInt(this._buf[this._curr]);

    let unpacked = header & 0x7fn;
    if (!(header & 0x80n)) {
      this._curr += 1;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 1]);
    unpacked |= (header & 0x7fn) << 7n;
    if (!(header & 0x80n)) {
      this._curr += 2;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 2]);
    unpacked |= (header & 0x7fn) << 14n;
    if (!(header & 0x80n)) {
      this._curr += 3;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 3]);
    unpacked |= (header & 0x7fn) << 21n;
    if (!(header & 0x80n)) {
      this._curr += 4;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 4]);
    unpacked |= (header & 0x7fn) << 28n;
    if (!(header & 0x80n)) {
      this._curr += 5;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 5]);
    unpacked |= (header & 0x7fn) << 35n;
    if (!(header & 0x80n)) {
      this._curr += 6;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 6]);
    unpacked |= (header & 0x7fn) << 42n;
    if (!(header & 0x80n)) {
      this._curr += 7;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 7]);
    unpacked |= (header & 0x7fn) << 49n;
    if (!(header & 0x80n)) {
      this._curr += 8;
      return unpacked;
    }
    header = BigInt(this._buf[this._curr + 8]);
    unpacked |= header << 56n;
    this._curr += 9;
    return unpacked;
  }

  private _read_bit(bit: { pos: number }): number {
    const b = this._buf[this._curr];
    const v = (b >> bit.pos++) & 1;
    if (bit.pos === 8) {
      bit.pos = 0;
      this._curr += 1;
    }
    return v;
  }

  private _read_6bits_i32(bit: { pos: number }): number {
    let num_i32 = 0;
    for (let i = 0; i < 6; i++) {
      const b = this._buf[this._curr];
      const v = (b >> bit.pos++) & 1;
      if (bit.pos === 8) {
        bit.pos = 0;
        this._curr++;
      }
      num_i32 = (num_i32 << 1) | v;
    }
    return num_i32;
  }

  private _read_xbit_u64(bit: { pos: number }, x: number): bigint {
    let num_u64 = 0n;
    for (let i = 0; i < x; i++) {
      const b = this._buf[this._curr];
      const v = (b >> bit.pos++) & 1;
      if (bit.pos === 8) {
        bit.pos = 0;
        this._curr++;
      }
      num_u64 = (num_u64 << 1n) | BigInt(v);
    }
    return num_u64;
  }
}

/**
 * Little-endian cursor over an array of bytes
 */
export class AbiReader extends Reader implements Iterable<unknown> {
  /**
   * Deserializes an ABI value to a JavaScript `Value`
   */
  readonly deserializers: Record<PrimitiveType, IPrimitiveLoader> = {
    [PrimitiveType.null]: this.read_null.bind(this),
    [PrimitiveType.bool]: this.read_bool.bind(this),
    [PrimitiveType.char]: this.read_char.bind(this),
    [PrimitiveType.int]: this.read_vi64.bind(this),
    [PrimitiveType.float]: this.read_f64.bind(this),
    [PrimitiveType.node]: (r) => {
      const ty = r.abi.types[r.abi.core.node];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_time]: (r) => {
      const ty = r.abi.types[r.abi.core.node_time];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_time_set]: (r) => {
      const ty = r.abi.types[r.abi.core.node_time_set];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_set]: (r) => {
      const ty = r.abi.types[r.abi.core.node_set];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_index]: (r) => {
      const ty = r.abi.types[r.abi.core.node_index];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_index_set]: (r) => {
      const ty = r.abi.types[r.abi.core.node_index_set];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_list]: (r) => {
      const ty = r.abi.types[r.abi.core.node_list];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_geo]: (r) => {
      const ty = r.abi.types[r.abi.core.node_geo];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.node_geo_set]: (r) => {
      const ty = r.abi.types[r.abi.core.node_geo_set];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.geo]: (r) => {
      const ty = r.abi.types[r.abi.core.geo];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.time]: (r) => {
      const ty = r.abi.types[r.abi.core.time];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.duration]: (r) => {
      const ty = r.abi.types[r.abi.core.duration];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.cubic]: (r) => {
      const ty = r.abi.types[r.abi.core.cubic];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.enum]: this.read_enum.bind(this),
    [PrimitiveType.object]: this.read_object.bind(this),
    [PrimitiveType.block_ref]: deserialize_error,
    [PrimitiveType.block_inline]: deserialize_error,
    [PrimitiveType.function]: (r) => {
      const ty = r.abi.types[r.abi.core.fn];
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.type]: (r) => {
      const ty = r.abi.types[r.abi.core.type];
      // TODO
      console.warn(`deserialization of type 'type' is not implemented`);
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.undefined]: () => undefined,
    [PrimitiveType.stringlit]: this.read_stringlit.bind(this),
    [PrimitiveType.field]: (r) => {
      const ty = r.abi.types[r.abi.core.field];
      // TODO
      console.warn(`deserialization of type 'field' is not implemented`);
      return ty.ctor.load(r, ty);
    },
    [PrimitiveType.error]: () => {
      throw new Error(`cannot deserialize a 'gc_type_error'`);
    },
  };

  constructor(
    readonly abi: Abi,
    buf: ArrayBuffer,
  ) {
    super(buf);
  }

  *[Symbol.iterator](): Iterator<unknown> {
    while (!this.is_empty) {
      yield this.deserialize();
    }
  }

  /**
   * Reads `major(u16)`, `magic(u16)` and `version(u32)` prior to calling `deserialize()`.
   *
   * Discards the headers and does not validate them against anything.
   *
   * Returns only the actual value.
   */
  deserializeWithHeaders(): Value {
    this.headers();
    return this.deserialize();
  }

  /**
   * @returns `[<protocol>, <magic>, <version>]`
   */
  headers(): [number, number, number] {
    const protocol = this.read_u16();
    if (protocol !== Abi.protocol_version) {
      throw new Error(`major version mismatch (expected=${Abi.protocol_version}, actual=${protocol})`);
    }
    const magic = this.read_u16();
    const version = this.read_u32();

    return [protocol, magic, version];
  }

  /**
   * Reads a type byte and deserializes based on the corresponding `PrimitiveType`
   * @returns {Value}
   */
  deserialize(): Value {
    const id = this.read_u8();
    const deserializer = this.deserializers[id as PrimitiveType];
    if (!deserializer) {
      throw new Error(`unknown primitive type <${id}>`);
    }
    return deserializer(this);
  }

  read_null(): null {
    return null;
  }

  read_stringlit(): string {
    let id = this.read_vu32();
    id >>= 1;
    return this.abi.symbols[id];
  }

  read_bool(): boolean {
    return this.read_u8() != 0;
  }

  /** A `char` is a Unicode code point, written as a varint. */
  read_char(): string {
    return String.fromCodePoint(Number(this.read_vu64()));
  }

  read_object(): Value {
    const id = this.read_vu32();
    const type = this.abi.types[id];
    if (type === undefined) {
      throw new Error(`unknown type id '${id}'`);
    }
    return type.ctor.load(this, type);
  }

  read_enum(): GCEnum {
    const id = this.read_vu32();
    const off = this.read_vu32();
    const type = this.abi.types[id];
    if (type === undefined) {
      throw new Error(`unknown enum id '${id}'`);
    }
    if (type.enum_values!.length > off) {
      return type.enum_values![off];
    }
    throw new Error(`no value registered for enum '${id}' at field offset '${off}'`);
  }

  read_function(): AbiFunction {
    const module = this.read_vu32();
    const type = this.read_vu32();
    const name = this.read_vu32();
    const fqn =
      type === 0
        ? `${this.abi.symbols[module]}::${this.abi.symbols[name]}`
        : `${this.abi.symbols[module]}::${this.abi.symbols[type]}::${this.abi.symbols[name]}`;
    const fn = this.abi.fn_by_fqn.get(fqn);
    if (fn === undefined) {
      throw new Error(`unknown function '${fqn}'`);
    }
    return fn;
  }

  read_nullable_mask(len: number): Uint8Array | undefined {
    let nullable_mask: Uint8Array | undefined;
    if (this.read_u8() === 1) {
      // we have a nullable mask
      const nullable_len = Math.ceil(len / 8);
      nullable_mask = new Uint8Array(this._view.buffer, this._curr, nullable_len);
      // skip nullable bitset
      this._curr += nullable_len;
    }
    return nullable_mask;
  }

  read_array(len: number, can_skip = true): globalThis.Array<Value> {
    if (len === 0 && can_skip) {
      return [];
    }
    const nullable_mask = this.read_nullable_mask(len);
    const all_slot_type = this.read_u8();
    let all_abi_type = -1;
    if (all_slot_type == PrimitiveType.object || all_slot_type == PrimitiveType.enum) {
      all_abi_type = this.read_vu32();
    }
    let is_monotonic = false;
    let monotonic_value: Value | undefined;
    if (all_slot_type != PrimitiveType.object && all_slot_type != PrimitiveType.undefined) {
      // 0: a value each, 1: one value for all, 2: the values written as columns
      const layout = this.read_u8();
      if (layout === 2) {
        return this.read_array_columns(len, nullable_mask, all_slot_type, all_abi_type);
      }
      if (layout > 2) {
        throw new Error(`unknown array layout '${layout}'`);
      }
      is_monotonic = layout === 1;
      if (is_monotonic) {
        monotonic_value = this.deserializers[all_slot_type as PrimitiveType](this);
      }
    }

    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
      if (nullable_mask) {
        if (is_elem_nullable(nullable_mask, i)) {
          arr[i] = null;
          continue;
        }
      }
      if (all_slot_type === PrimitiveType.undefined) {
        arr[i] = this.deserialize();
      } else if (all_slot_type === PrimitiveType.object) {
        const type_id = all_abi_type === -1 ? this.read_vu32() : all_abi_type;
        const abi_type = this.abi.types[type_id];
        if (!abi_type) {
          throw new Error(`unknown type id '${type_id}'`);
        }
        arr[i] = abi_type.ctor.load(this, abi_type);
      } else if (all_slot_type === PrimitiveType.enum && !is_monotonic) {
        const type_id = all_abi_type === -1 ? this.read_vu32() : all_abi_type;
        const field_off = this.read_vu32();
        const abi_type = this.abi.types[type_id];
        arr[i] = abi_type.enum_values![field_off];
      } else if (all_slot_type === PrimitiveType.float && !is_monotonic) {
        arr[i] = this.read_f64();
      } else if (!is_monotonic) {
        arr[i] = this.deserializers[all_slot_type as PrimitiveType](this);
      } else {
        arr[i] = monotonic_value;
      }
    }
    return arr;
  }

  /**
   * Reads the `len` values of an array written as columns: the values set, in pages, each a column of 64-bit values
   * of `slot_type`, a scalar type. An enum column holds the entries of type `abi_type`.
   */
  private read_array_columns(
    len: number,
    nullable_mask: Uint8Array | undefined,
    slot_type: number,
    abi_type: number,
  ): globalThis.Array<Value> {
    let nb_set = len;
    if (nullable_mask) {
      for (let i = 0; i < len; i++) {
        if (is_elem_nullable(nullable_mask, i)) {
          nb_set--;
        }
      }
    }
    const make = this.column_value(slot_type, abi_type);
    const words = readColumnPages(this, nb_set, slot_type === PrimitiveType.float);
    const floats = new Float64Array(words.buffer);
    const arr = new Array(len);
    let k = 0;
    for (let i = 0; i < len; i++) {
      if (nullable_mask && is_elem_nullable(nullable_mask, i)) {
        arr[i] = null;
        continue;
      }
      arr[i] = make === null ? floats[k] : make(words[2 * k], words[2 * k + 1]);
      k++;
    }
    return arr;
  }

  /**
   * The value of `slot_type` (of type `abi_type` for an enum) a column holds as the 64 bits `lo`, `hi`; null for a
   * float, which reads its bits as they are.
   */
  private column_value(slot_type: number, abi_type: number): ((lo: number, hi: number) => Value) | null {
    const core = this.abi.core;
    const ctor = (offset: number) => this.abi.types[offset].ctor as unknown as new (value: number | bigint) => Value;
    const bits = (lo: number, hi: number) => (BigInt(hi) << 32n) | BigInt(lo);
    switch (slot_type) {
      case PrimitiveType.float:
        return null;
      case PrimitiveType.bool:
        return (lo) => lo !== 0;
      case PrimitiveType.char:
        return (lo) => String.fromCodePoint(lo);
      case PrimitiveType.int:
        return columnInt;
      case PrimitiveType.time: {
        const Time = ctor(core.time);
        return (lo, hi) => new Time(columnInt(lo, hi));
      }
      case PrimitiveType.duration: {
        const Duration = ctor(core.duration);
        return (lo, hi) => new Duration(columnInt(lo, hi));
      }
      case PrimitiveType.geo: {
        const Geo = ctor(core.geo);
        return (lo, hi) => new Geo(bits(lo, hi));
      }
      case PrimitiveType.cubic: {
        // written as its 8 bytes elsewhere: read through the loader of its type
        const ty = this.abi.types[core.cubic];
        return (lo, hi) => {
          const r = new AbiReader(this.abi, new Uint32Array([lo, hi]).buffer);
          return ty.ctor.load(r, ty);
        };
      }
      case PrimitiveType.enum: {
        const type = this.abi.types[abi_type];
        if (type === undefined || type.enum_values === undefined) {
          throw new Error(`unknown enum id '${abi_type}'`);
        }
        const entries = type.enum_values;
        return (lo, hi) => {
          if (hi !== 0 || lo >= entries.length) {
            throw new Error(`no value registered for enum '${abi_type}' at field offset '${lo}'`);
          }
          return entries[lo];
        };
      }
      case PrimitiveType.node:
      case PrimitiveType.node_time:
      case PrimitiveType.node_time_set:
      case PrimitiveType.node_set:
      case PrimitiveType.node_index:
      case PrimitiveType.node_index_set:
      case PrimitiveType.node_list:
      case PrimitiveType.node_geo:
      case PrimitiveType.node_geo_set: {
        const Node = ctor(NODE_TYPES[slot_type](core));
        return (lo, hi) => new Node(bits(lo, hi));
      }
      default:
        throw new Error(`array of type '${slot_type}' cannot be written as columns`);
    }
  }
}

/** The ABI type of each node tag. */
const NODE_TYPES: Record<number, (core: Abi['core']) => number> = {
  [PrimitiveType.node]: (core) => core.node,
  [PrimitiveType.node_time]: (core) => core.node_time,
  [PrimitiveType.node_time_set]: (core) => core.node_time_set,
  [PrimitiveType.node_set]: (core) => core.node_set,
  [PrimitiveType.node_index]: (core) => core.node_index,
  [PrimitiveType.node_index_set]: (core) => core.node_index_set,
  [PrimitiveType.node_list]: (core) => core.node_list,
  [PrimitiveType.node_geo]: (core) => core.node_geo,
  [PrimitiveType.node_geo_set]: (core) => core.node_geo_set,
};

/**
 * A growable Uint8Array to write little-endian values
 */
export class Writer {
  protected _buf: Uint8Array;
  protected _curr = 0;
  protected _view: DataView;
  readonly txt: TextEncoder;

  constructor(capacityOrBuffer: number | ArrayBuffer = 2048) {
    this._buf =
      typeof capacityOrBuffer === 'number' ? new Uint8Array(capacityOrBuffer) : new Uint8Array(capacityOrBuffer);
    // see https://v8.dev/blog/dataview
    this._view = new DataView(this._buf.buffer);
    this.txt = new TextEncoder();
  }

  /**
   * Returns a slice of the current writer buffer from `0` to `this._curr`
   */
  get buffer(): Uint8Array<ArrayBuffer> {
    return this._buf.slice(0, this._curr);
  }

  /**
   * Fills the buffer with zeroes and reset the cursor to `0`.
   *
   * This means that the already allocated space is kept.
   */
  clear() {
    this._buf.fill(0);
    this._curr = 0;
  }

  /**
   * Ensures the underlying buffer has enough capacity to add `n` more bytes
   * @param n number of bytes
   */
  reserve(n: number): void {
    if (this._buf.length >= this._curr + n) {
      return;
    }
    const new_buf = new Uint8Array(closest_upper_power_of_2(this._buf.length + n));
    new_buf.set(this._buf, 0);
    this._buf = new_buf;
    this._view = new DataView(this._buf.buffer);
  }

  write_u8(v: number) {
    this.reserve(1);
    this._view.setUint8(this._curr, v);
    this._curr += 1;
  }

  /**
   * Reserves a `u8` boolean slot to be updated later on
   */
  write_bool_slot(): { update: (v: boolean) => void } {
    this.reserve(1);
    const off = this._curr;
    this._curr += 1;
    return {
      update: (v) => {
        this._view.setUint8(off, v ? 1 : 0);
      },
    };
  }

  write_i8(v: number) {
    this.reserve(1);
    this._view.setInt8(this._curr, v);
    this._curr += 1;
  }

  write_u16(v: number) {
    this.reserve(2);
    this._view.setUint16(this._curr, v, true);
    this._curr += 2;
  }

  write_u32(v: number) {
    this.reserve(4);
    this._view.setUint32(this._curr, v, true);
    this._curr += 4;
  }

  /**
   * Reserves a `u32` slot to be updated later on
   */
  write_u32_slot(): { update: (v: number) => void } {
    this.reserve(4);
    const off = this._curr;
    this._curr += 4;
    return {
      update: (v) => {
        this._view.setUint32(off, v, true);
      },
    };
  }

  write_i32(v: number) {
    this.reserve(4);
    this._view.setInt32(this._curr, v, true);
    this._curr += 4;
  }

  write_vu32(v: number) {
    this.reserve(5); // maximum byte length of a varint 32

    this._buf[this._curr] = v & 0x7f;
    if (v < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    v >>= 7;
    this._buf[this._curr] = v & 0x7f;
    if (v < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    v >>= 7;
    this._buf[this._curr] = v & 0x7f;
    if (v < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    v >>= 7;
    this._buf[this._curr] = v & 0x7f;
    if (v < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    v >>= 7;
    this._buf[this._curr] = v;
    this._curr++;
  }

  write_vi64(v: bigint) {
    // zig-zag conversion to unsigned
    this.write_vu64((v << 1n) ^ (v >> 63n));
  }

  write_vu64(x: bigint) {
    this.reserve(9); // maximum byte length of a varint64
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x & 0x7fn);
    if (x < 0x80) {
      this._curr++;
      return;
    }

    this._buf[this._curr++] |= 0x80;
    x >>= 7n;
    this._buf[this._curr] = Number(x);
    this._curr++;
  }

  write_u64(v: bigint) {
    this.reserve(8);
    this._view.setBigUint64(this._curr, v, true);
    this._curr += 8;
  }

  write_u64_number(v: bigint | number) {
    this.reserve(8);
    this._view.setBigUint64(this._curr, typeof v === 'bigint' ? v : BigInt(v), true);
    this._curr += 8;
  }

  write_i64(v: bigint) {
    this.reserve(8);
    this._view.setBigInt64(this._curr, v, true);
    this._curr += 8;
  }

  write_i64_number(v: bigint | number) {
    this.reserve(8);
    this._view.setBigInt64(this._curr, typeof v === 'bigint' ? v : BigInt(v), true);
    this._curr += 8;
  }

  write_f32(v: number) {
    this.reserve(4);
    this._view.setFloat32(this._curr, v, true);
    this._curr += 4;
  }

  write_f64(v: number) {
    this.reserve(8);
    this._view.setFloat64(this._curr, v, true);
    this._curr += 8;
  }

  write_pf64(v: number, precision: AbiPrecision) {
    if (precision === AbiPrecision.p_0) {
      this.write_f64(v);
    } else {
      const x = v * F64_DIVIDERS[precision];
      this.write_vu64(BigInt(x | 0));
    }
  }

  write_bool(v: boolean) {
    this.reserve(1);
    this._view.setUint8(this._curr, v ? 1 : 0);
    this._curr += 1;
  }

  /**
   * Writes the given bytes to the underlying buffer.
   *
   * *This method does not write any length header.*
   * @param bytes
   */
  write_all(bytes: Uint8Array) {
    this.reserve(bytes.length);
    this._buf.set(bytes, this._curr);
    this._curr += bytes.length;
  }

  /**
   * Encodes the given string as UTF-8.
   *
   * This method writes the string's length as a vu32 before the actual UTF-8 bytes.
   */
  write_string(v: string) {
    const bytes = this.txt.encode(v);
    this.write_vu32(bytes.byteLength << 1);
    this.write_all(bytes);
  }
}

/**
 * A growable Uint8Array to write little-endian values
 */
export class AbiWriter extends Writer {
  constructor(
    readonly abi: Abi,
    capacityOrBuffer: number | ArrayBuffer = 2048,
  ) {
    super(capacityOrBuffer);
  }

  /**
   * Writes ABI headers into the buffer
   */
  headers(): void {
    this.write_u16(Abi.protocol_version);
    this.write_u16(this.abi.magic);
    this.write_u32(this.abi.version);
  }

  serialize(value: Value, target_type?: AbiType): void {
    if (!target_type) {
      // Typescript does not understand that 'value' as param must be of the right type
      // in regard to the method because we used typeof value;
      // oxlint-disable-next-line typescript/no-explicit-any
      (this[typeof value] as any)(value);
    } else if (target_type.offset === this.abi.core.float) {
      if (value === null) {
        this.null();
      } else if (typeof value === 'number') {
        this.float(value as number);
      } else {
        this.serialize(value);
      }
    } else if (target_type.offset === this.abi.core.char) {
      if (value === null) {
        this.null();
      } else if (typeof value === 'string') {
        this.char(value as string);
      } else {
        this.serialize(value);
      }
    } else if (target_type.generic_abi_type === this.abi.core.array && Array.isArray(value)) {
      // monomorphic array
      this.write_u8(PrimitiveType.object);
      this.write_vu32(target_type.offset);
      this.write_vu32(value.length);
      this.write_array(value, undefined, target_type);
    } else if (target_type.generic_abi_type === this.abi.core.map && value instanceof Map) {
      // monomorphic map
      this.write_u8(PrimitiveType.object);
      this.write_vu32(target_type.offset);
      this.write_vu32(value.size);
      this.write_map(value, target_type);
    } else if (target_type.generic_abi_type === this.abi.core.table && value instanceof gcreg.core.Table) {
      this.write_u8(PrimitiveType.object);
      this.write_vu32(target_type.offset);
      value.saveContent(this);
    } else if (value instanceof GCObject && target_type.generic_abi_type !== value.$type.generic_abi_type) {
      // transtype the value
      Object.assign(value, { $type: target_type });
      this.serialize(value);
    } else {
      // Typescript does not understand that 'value' as param must be of the right type
      // in regard to the method because we used typeof value;
      // oxlint-disable-next-line typescript/no-explicit-any
      (this[typeof value] as any)(value);
    }
  }

  /**
   * Serializes the given value without type header
   * @param value
   */
  serializeRaw(value: Value, target_type?: AbiType): void {
    // Typescript does not understand that 'value' as param must be of the right type
    // in regard to the method because we used typeof value;
    // oxlint-disable-next-line typescript/no-explicit-any
    (this[`raw_${typeof value}`] as any)(value, target_type);
  }

  /**
   * Serializes a `number` as an `int` when it is a safe integer (see {@link isIntNumber}), else as a `float`
   */
  number(value: number): void {
    if (isIntNumber(value)) {
      this.write_u8(PrimitiveType.int);
      this.write_vi64(BigInt(value));
    } else {
      this.write_u8(PrimitiveType.float);
      this.write_f64(value);
    }
  }

  raw_number(value: number, target_type?: AbiType): void {
    if (target_type && target_type.offset == this.abi.core.int) {
      if (!Number.isInteger(value) || value < -(2 ** 63) || value >= 2 ** 63) {
        throw new Error(`an 'int' is a whole number within 64 bits, got '${value}'`);
      }
      this.write_vi64(BigInt(value));
    } else if (target_type && target_type.offset === this.abi.core.float) {
      this.write_f64(value);
    } else if (isIntNumber(value)) {
      this.write_vi64(BigInt(value));
    } else {
      this.write_f64(value);
    }
  }

  float(value: number): void {
    this.write_u8(PrimitiveType.float);
    this.write_f64(value);
  }

  /**
   * Serializes a `boolean`
   */
  boolean(value: boolean): void {
    this.write_u8(PrimitiveType.bool);
    this.write_bool(value);
  }

  raw_boolean(value: boolean): void {
    this.write_bool(value);
  }

  /**
   * Serializes `undefined` as if it were `null`
   */
  undefined(): void {
    this.null();
  }

  raw_undefined(): void {
    // noop
  }

  null(): void {
    this.write_u8(PrimitiveType.null);
  }

  char(c: string): void {
    this.write_u8(PrimitiveType.char);
    this.raw_char(c);
  }

  /** A `char` is one Unicode code point, written as a varint. */
  raw_char(c: string): void {
    const code = c.codePointAt(0);
    if (code === undefined || c.length !== (code > 0xffff ? 2 : 1)) {
      throw new Error(`a 'char' is one character, got '${c}'`);
    }
    this.write_vu32(code);
  }

  /**
   * Serializes a `string` either as a `stringlit` or an `object` (string)
   * based on whether or not the value is already present in the ABI symbols
   */
  string(value: string): void {
    const off = this.abi.symbol_ids.get(value);
    if (off === undefined) {
      this.write_u8(PrimitiveType.object);
      this.write_vu32(this.abi.core.string);
      this.write_string(value);
      return;
    }

    this.write_u8(PrimitiveType.stringlit);
    this.write_vu32((off << 1) | 1);
  }

  /** A `string` is written as a `char` when `target_type` is one, else as a `String`. */
  raw_string(value: string, target_type?: AbiType): void {
    if (target_type && target_type.offset === this.abi.core.char) {
      this.raw_char(value);
      return;
    }
    const off = this.abi.symbol_ids.get(value);
    if (off === undefined) {
      this.write_string(value);
      return;
    }

    this.write_vu32((off << 1) | 1);
  }

  /**
   * Serializes a `bigint` as `int`
   */
  bigint(value: bigint): void {
    this.write_u8(PrimitiveType.int);
    this.write_vi64(value);
  }

  raw_bigint(value: bigint): void {
    this.write_vi64(value);
  }

  /**
   * Serializes an `object` to either `null`, `object` (string), `object` (array), `object` (map)
   * or using the `GCObject.save()` method based on the value.
   */
  object(value: object): void {
    if (value instanceof GCObject) {
      value.save(this);
    } else if (value instanceof String) {
      this.string(value.valueOf());
    } else if (value instanceof Symbol) {
      this.symbol(value.valueOf());
    } else if (value instanceof Array) {
      new gcreg.core.Array(value).save(this);
    } else if (value instanceof Map) {
      new gcreg.core.Map(value).save(this);
    } else if (value === null) {
      this.null();
    } else {
      this.js_object(value);
    }
  }

  object_with_type(value: object): void {
    if (value instanceof GCObject) {
      this.write_vu32(value.$type.offset);
      value.saveContent(this);
    } else if (value instanceof String) {
      this.write_vu32(this.abi.core.string);
      this.raw_string(value.valueOf());
    } else if (value instanceof Symbol) {
      this.write_vu32(this.abi.core.string);
      this.raw_symbol(value.valueOf());
    } else if (value instanceof Array) {
      this.write_vu32(this.abi.core.array);
      this.write_vu32(value.length);
      this.write_array(value);
    } else if (value instanceof Map) {
      this.write_vu32(this.abi.core.map);
      this.write_vu32(value.size);
      this.write_map(value);
    } else if (value === null) {
      throw new Error(`unexpected 'null' value in 'object_with_type'`);
    } else {
      this.object_with_type(GCObject.from(value, this.abi));
    }
  }

  js_object(value: object): void {
    try {
      GCObject.from(value, this.abi).save(this);
    } catch {
      // if we cannot find a type that matches, send the object as a Map
      new gcreg.core.Map(new Map(Object.entries(value))).save(this);
    }
  }

  /**
   * Serializes an `object` just like `object()` does but without the header
   * @param value
   */
  raw_object(value: object): void {
    if (value instanceof GCObject) {
      value.saveContent(this);
    } else if (value instanceof String || typeof value === 'string') {
      this.raw_string(value.valueOf());
    } else if (value instanceof Symbol) {
      this.raw_symbol(value.valueOf());
    } else if (value instanceof Array) {
      this.write_vu32(value.length);
      this.write_array(value);
    } else if (value instanceof Map) {
      this.write_vu32(value.size);
      this.write_map(value);
    } else if (value === null) {
      // noop, 'null' are skipped when serializing without type header
    } else {
      this.raw_js_object(value);
    }
  }

  raw_js_object(value: object): void {
    try {
      GCObject.from(value, this.abi).saveContent(this);
    } catch {
      // if we cannot find a type that matches, send the object as a Map
      new gcreg.core.Map(new Map(Object.entries(value))).saveContent(this);
    }
  }

  /**
   * This always throws
   */
  function(): void {
    throw new Error('Javascript functions are not serializable');
  }

  raw_function(): void {
    throw new Error('Javascript functions are not serializable');
  }

  symbol(value: symbol): void {
    if (value.description) {
      this.string(value.description);
      return;
    }
    throw new Error('Javascript symbol without descriptions are not serializable');
  }

  raw_symbol(value: symbol): void {
    if (value.description) {
      this.raw_string(value.description);
      return;
    }
    throw new Error('Javascript symbol without descriptions are not serializable');
  }

  /**
   * Serializes a map into this writer.
   *
   * *Note: this does not write the length*
   * @param map
   */
  write_map(map: globalThis.Map<unknown, unknown>, type?: AbiType): void {
    const key_type_off = type?.g1();
    const key_type = key_type_off === undefined ? undefined : this.abi.types[key_type_off];
    const val_type_off = type?.g2();
    const val_type = val_type_off === undefined ? undefined : this.abi.types[val_type_off];
    map.forEach((value, key) => {
      this.serialize(key, key_type);
      this.serialize(value, val_type);
    });
  }

  /**
   * Serializes an array into this writer.
   *
   * *Note: this does not write the length*
   * @param arr
   * @returns
   */
  write_array(arr: Value[], can_skip = true, target_type?: AbiType): void {
    if (arr.length === 0 && can_skip) {
      return;
    }
    let elem_type: AbiType | undefined;
    if (target_type) {
      elem_type = this.abi.types[target_type.g1()];
    }
    const nullable_slot = this.write_bool_slot();

    let nullable_bitset_len: number | undefined;

    let slot_type_and = 255; // u8::MAX
    let slot_type_or = 0;
    let object_type_and = 4294967295; // u32::MAX
    let object_type_or = 0;
    let object_type: AbiType | undefined;

    for (let i = 0; i < arr.length; i++) {
      const value = arr[i];
      switch (typeof value) {
        case 'symbol':
        case 'string': {
          if (typeof value === 'string' && elem_type && elem_type.offset === this.abi.core.char) {
            slot_type_and &= PrimitiveType.char;
            slot_type_or |= PrimitiveType.char;
            break;
          }
          slot_type_and &= PrimitiveType.object;
          slot_type_or |= PrimitiveType.object;
          object_type = this.abi.types[this.abi.core.string];
          object_type_and &= object_type.mapped_type_off;
          object_type_or |= object_type.mapped_type_off;
          break;
        }
        case 'number': {
          if (elem_type && elem_type.offset === this.abi.core.float) {
            slot_type_and &= PrimitiveType.float;
            slot_type_or |= PrimitiveType.float;
          } else if (elem_type && elem_type.offset === this.abi.core.int) {
            slot_type_and &= PrimitiveType.int;
            slot_type_or |= PrimitiveType.int;
          } else if (isIntNumber(value)) {
            slot_type_and &= PrimitiveType.int;
            slot_type_or |= PrimitiveType.int;
          } else {
            slot_type_and &= PrimitiveType.float;
            slot_type_or |= PrimitiveType.float;
          }
          break;
        }
        case 'bigint': {
          slot_type_and &= PrimitiveType.int;
          slot_type_or |= PrimitiveType.int;
          break;
        }
        case 'boolean': {
          slot_type_and &= PrimitiveType.bool;
          slot_type_or |= PrimitiveType.bool;
          break;
        }
        case 'undefined': {
          if (nullable_bitset_len === undefined) {
            // reserve enough space for a null bitset of all elements
            nullable_bitset_len = Math.ceil(arr.length / 8);
            this.reserve(nullable_bitset_len);
          }
          this._buf[this._curr + (i >> 3)] |= 1 << (i & 7);
          break;
        }
        case 'object': {
          if (value === null) {
            if (nullable_bitset_len === undefined) {
              // reserve enough space for a null bitset of all elements
              nullable_bitset_len = Math.ceil(arr.length / 8);
              this.reserve(nullable_bitset_len);
            }
            this._buf[this._curr + (i >> 3)] |= 1 << (i & 7);
          } else if (value instanceof GCEnum) {
            slot_type_and &= PrimitiveType.enum;
            slot_type_or |= PrimitiveType.enum;
            object_type = value.$type;
            object_type_and &= object_type.mapped_type_off;
            object_type_or |= object_type.mapped_type_off;
          } else if (value instanceof GCObject) {
            // if we have an instance of core.node, we want the slot_type to reflect that
            const slot_type = primitiveType(value.$type);
            slot_type_and &= slot_type;
            slot_type_or |= slot_type;
            object_type = value.$type;
            object_type_and &= object_type.mapped_type_off;
            object_type_or |= object_type.mapped_type_off;
          } else if (Array.isArray(value)) {
            slot_type_and &= PrimitiveType.object;
            slot_type_or |= PrimitiveType.object;
            object_type = this.abi.types[this.abi.core.array];
            object_type_and &= object_type.mapped_type_off;
            object_type_or |= object_type.mapped_type_off;
          } else if (value instanceof Map) {
            slot_type_and &= PrimitiveType.object;
            slot_type_or |= PrimitiveType.object;
            object_type = this.abi.types[this.abi.core.map];
            object_type_and &= object_type.mapped_type_off;
            object_type_or |= object_type.mapped_type_off;
          } else if ('_type' in value && typeof value._type === 'string') {
            const abi_type = this.abi.type_by_fqn.get(value._type);
            if (abi_type) {
              if (abi_type.is_enum) {
                slot_type_and &= PrimitiveType.enum;
                slot_type_or |= PrimitiveType.enum;
              } else {
                // if we have an instance of core.node, we want the slot_type to reflect that
                const slot_type = primitiveType(abi_type);
                slot_type_and &= slot_type;
                slot_type_or |= slot_type;
              }
              object_type = abi_type;
              object_type_and &= object_type.mapped_type_off;
              object_type_or |= object_type.mapped_type_off;
            }
          }
          break;
        }
        case 'function': {
          slot_type_and &= PrimitiveType.error;
          slot_type_or |= PrimitiveType.error;
          break;
        }
      }
    }

    if (nullable_bitset_len !== undefined) {
      nullable_slot.update(true);
      this._curr += nullable_bitset_len;
    } else {
      nullable_slot.update(false);
    }

    const slot_type = slot_type_and === slot_type_or ? slot_type_and : PrimitiveType.undefined;
    const object_type_id = object_type_and === object_type_or ? BigInt(object_type_and) : 4294967295n;
    this.write_u8(slot_type);
    if (slot_type == PrimitiveType.object || slot_type == PrimitiveType.enum) {
      this.write_vu64(object_type_id);
    }
    if (slot_type !== PrimitiveType.undefined && slot_type !== PrimitiveType.object) {
      // in JS we never check if the array is monotonic
      this.write_bool(false);
    }
    if (slot_type === PrimitiveType.undefined) {
      for (let i = 0; i < arr.length; i++) {
        const elem = arr[i];
        if (elem !== null && elem !== undefined) {
          this.serialize(elem, elem_type);
        }
      }
    } else if (slot_type === PrimitiveType.object || slot_type === PrimitiveType.enum) {
      if (object_type_id === 4294967295n) {
        for (let i = 0; i < arr.length; i++) {
          const elem = arr[i];
          if (elem !== null && elem !== undefined) {
            this.object_with_type(elem);
          }
        }
      } else {
        for (let i = 0; i < arr.length; i++) {
          const elem = arr[i] as GCObject | null | undefined;
          if (elem !== null && elem !== undefined) {
            this.serializeRaw(elem);
          }
        }
      }
    } else {
      for (let i = 0; i < arr.length; i++) {
        const elem = arr[i];
        if (elem !== null && elem !== undefined) {
          this.serializeRaw(elem, elem_type);
        }
      }
    }
  }
}

function is_elem_nullable(nullable_mask: Uint8Array, i: number): boolean {
  return (nullable_mask[i >> 3] & (1 << (i & 7))) !== 0;
}

function closest_upper_power_of_2(value: number) {
  if (value < 1) {
    return 1;
  }

  // subtract 1 from the number to get the closest power of 2 lower than the number
  let closestPower = value - 1;
  // then perform a bitwise OR operation to set all bits to the right of the highest set bit
  closestPower |= closestPower >>> 1;
  closestPower |= closestPower >>> 2;
  closestPower |= closestPower >>> 4;
  closestPower |= closestPower >>> 8;
  closestPower |= closestPower >>> 16;
  closestPower++;

  return closestPower;
}

/**
 * Whether a `number` with no target type is written as an `int`: a whole number that a `float` would not keep better.
 * `-0`, and whole numbers past 2^53, which a `number` holds only rounded, are written as a `float`, as they are.
 */
function isIntNumber(value: number): boolean {
  return Number.isSafeInteger(value) && !Object.is(value, -0);
}

// /**
//  * Counts leading zeroes
//  * @param v
//  * @returns
//  */
// function clz64(v: bigint): number {
//   if (v === 0n) {
//     return 64;
//   }
//   return Math.clz32(Number(v >> 32n)) + Math.clz32(Number(v & 0xffffffffn));
// }

// /**
//  * Counts trailing zeroes
//  * @param v
//  */
// function ctz64(v: bigint): number {
//   if (v === 0n) {
//     return 64;
//   }
//   let tz = 0;
//   while ((v & 1n) === 0n) {
//     tz++;
//     v >>= 1n;
//   }
//   return tz;
// }
