// One entry per fixtures/<i>.gcb produced by test/tests.gcl::write_fixtures().
// `name` is used in test names (so --test-name-pattern can target one).
// `expected` is the deserialized JSON-shape expected by the SDK's AbiReader.
// `check`, when given, must hold for the decoded value and for its round trip. A node fixture
// has no `expected`, since its id is picked by the store.

export const fixtures = [
  { name: 'bool true',          expected: true },
  { name: 'bool false',         expected: false },
  { name: 'int 0',              expected: 0 },
  { name: 'int 42',             expected: 42 },
  { name: 'int -1',             expected: -1 },
  { name: 'int::max',           expected: 9223372036854775807n },
  { name: 'int::min',           expected: -9223372036854775808n },
  { name: 'float 3.14',         expected: 3.14 },
  { name: 'float -2.5',         expected: -2.5 },
  { name: 'String "hello"',     expected: 'hello' },
  { name: 'String empty',       expected: '' },
  { name: "char 'c'",           expected: 'c' },
  { name: 'duration 42_us',     expected: 42 },
  { name: 'duration 3_s',       expected: 3_000_000 },
  { name: 'array empty',        expected: [] },
  { name: 'Array<int>',         expected: [1, 2, 3] },
  { name: 'Array<String>',      expected: ['a', 'b', 'c'] },
  { name: 'mixed array',        expected: [1, 'two', 3, true] },
  { name: 'Map empty',          expected: {} },
  { name: 'Map<String,int>',    expected: { x: 1, y: 2 } },
  {
    name: 'Person Alice',
    expected: { _type: 'tests::Person', name: 'Alice', age: 30, nickname: null },
  },
  {
    name: 'Person Bob',
    expected: { _type: 'tests::Person', name: 'Bob', age: 7, nickname: 'Bobby' },
  },
  {
    name: 'Box<int>',
    expected: { _type: 'tests::Box<core::int>', value: 42 },
  },
  { name: 'Color::red',         expected: 'red' },
  { name: 'Color::blue',        expected: 'blue' },
  { name: 'CalendarUnit::day',  expected: 'day' },
  {
    name: 'geo',
    expected: { lat: 49.6, lng: 6.13 },
    epsilon: 1e-3,
  },
  {
    name: 'Tensor f64 [3]',
    expected: {
      _type: 'core::Tensor',
      shape: [3],
      type: 'f64',
      data: [1, 2, 3],
    },
    // Tensor's `dim` field is implementation-detail; check structurally only.
    partial: ['_type', 'shape', 'type', 'data'],
  },
  {
    name: 'nodeSet<int>',
    check: (/** @type {unknown} */ v) => v instanceof gc.core.nodeSet && gc.sdk.isNode(v),
  },
  {
    name: 'Box<nodeSet<int>>',
    expected: { _type: 'tests::Box<core::nodeSet<core::int>>' },
    partial: ['_type'],
    check: (/** @type {any} */ v) => v.value instanceof gc.core.nodeSet,
  },
  {
    name: 'nodeIndexSet<String, int>',
    check: (/** @type {unknown} */ v) => v instanceof gc.core.nodeIndexSet && gc.sdk.isNode(v),
  },
  {
    name: 'Box<nodeIndexSet<String, int>>',
    expected: { _type: 'tests::Box<core::nodeIndexSet<core::String,core::int>>' },
    partial: ['_type'],
    check: (/** @type {any} */ v) => v.value instanceof gc.core.nodeIndexSet,
  },
  {
    name: 'nodeTimeSet<int>',
    check: (/** @type {unknown} */ v) => v instanceof gc.core.nodeTimeSet && gc.sdk.isNode(v),
  },
  {
    name: 'Box<nodeTimeSet<int>>',
    expected: { _type: 'tests::Box<core::nodeTimeSet<core::int>>' },
    partial: ['_type'],
    check: (/** @type {any} */ v) => v.value instanceof gc.core.nodeTimeSet,
  },
  {
    name: 'nodeGeoSet<int>',
    check: (/** @type {unknown} */ v) => v instanceof gc.core.nodeGeoSet && gc.sdk.isNode(v),
  },
  {
    name: 'Box<nodeGeoSet<int>>',
    expected: { _type: 'tests::Box<core::nodeGeoSet<core::int>>' },
    partial: ['_type'],
    check: (/** @type {any} */ v) => v.value instanceof gc.core.nodeGeoSet,
  },
  {
    name: 'Error oops',
    expected: { _type: 'core::Error', message: 'oops', stack: [] },
  },
  { name: 'null',               expected: null },
  // [values, reference]: the values written as columns, then the same values followed by 'end', written one by one
  ...[
    'columns: ints by frame of reference, tight',
    'columns: ints by frame of reference, in lanes',
    'columns: ints by frame of reference with a divisor',
    'columns: negative ints',
    'columns: ints by deltas',
    'columns: ints by runs of deltas',
    'columns: ints by runs',
    'columns: ints on 64 bits',
    'columns: ints over three pages',
    'columns: floats by ALP, tight',
    'columns: floats by ALP, in lanes',
    'columns: floats by ALP with exceptions',
    'columns: floats by ALP-RD',
    'columns: floats by runs of XOR values',
    'columns: floats by runs of ALP-RD values',
    'columns: floats over three pages',
    'columns: subnormal and unrounded floats',
    'columns: bools',
    'columns: chars',
    'columns: times',
    'columns: durations',
    'columns: geos',
    'columns: enums',
    'columns: nodes',
    'columns: nullable ints',
  ].map((name) => ({
    name,
    check: (/** @type {any} */ v) => sameValues(v[0], v[1].slice(0, -1)) && v[1].at(-1) === 'end',
  })),
  {
    name: 'columns: Table',
    check: (/** @type {any} */ v) =>
      v[0] instanceof gc.core.Table &&
      v[0].cols.length === 4 &&
      v[0].cols.every((/** @type {unknown[]} */ col, /** @type {number} */ c) =>
        sameValues(col, v[1].map((/** @type {unknown[]} */ row) => row[c])),
      ),
  },
  // chars are code points, written as varints
  { name: "char 'é'", expected: 'é' },
  { name: "char '😀'", expected: '😀' },
  { name: 'chars beyond ASCII', expected: ['a', 'é', '€', '😀'] },
  {
    name: 'char fields',
    check: (/** @type {any} */ v) =>
      v.length === 4 && v.every((/** @type {any} */ g) => g.c.codePointAt(0) === g.code && [...g.c].length === 1),
  },
  // whole floats a JS number cannot tell from an int keep their value: -0, past 2^53, past 2^63
  {
    name: 'whole floats',
    check: (/** @type {any} */ v) => sameValues(v, [1e300, -0, 2 ** 60, -(2 ** 63), 2 ** 64, 7]),
  },
  ...[
    'columns: floats by ALP-RD, tight',
    'columns: floats by ALP-RD without codes',
    'columns: floats by ALP-RD with exceptions',
    'columns: floats by XOR',
    'columns: floats by runs of ALP values',
  ].map((name) => ({
    name,
    check: (/** @type {any} */ v) => sameValues(v[0], v[1].slice(0, -1)) && v[1].at(-1) === 'end',
  })),
];

/**
 * Whether `a` and `b` hold the same values: the same bits for floats, the same `value` for times, durations, geos and
 * nodes, the same entry for enums.
 * @param {unknown[]} a
 * @param {unknown[]} b
 */
function sameValues(a, b) {
  return Array.isArray(a) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
}

/**
 * @param {any} a
 * @param {any} b
 */
function sameValue(a, b) {
  if (typeof a === 'number' || typeof b === 'number') {
    return Object.is(a, b);
  }
  if (a !== null && typeof a === 'object' && 'value' in a) {
    return b !== null && a.constructor === b.constructor && a.value === b.value;
  }
  return a === b;
}
