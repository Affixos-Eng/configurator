'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cbor = require('../js/cbor.js');

const hex = (b) => Buffer.from(b).toString('hex');

test('encodes integers per RFC 8949 appendix A', () => {
  assert.equal(hex(cbor.encode(0)), '00');
  assert.equal(hex(cbor.encode(23)), '17');
  assert.equal(hex(cbor.encode(24)), '1818');
  assert.equal(hex(cbor.encode(255)), '18ff');
  assert.equal(hex(cbor.encode(256)), '190100');
  assert.equal(hex(cbor.encode(65535)), '19ffff');
  assert.equal(hex(cbor.encode(65536)), '1a00010000');
  assert.equal(hex(cbor.encode(4294967295)), '1affffffff');
  assert.equal(hex(cbor.encode(4294967296)), '1b0000000100000000');
  assert.equal(hex(cbor.encode(-1)), '20');
  assert.equal(hex(cbor.encode(-10)), '29');
  assert.equal(hex(cbor.encode(-100)), '3863');
  assert.equal(hex(cbor.encode(-1000)), '3903e7');
});

test('encodes strings, bytes, bool, null, arrays, maps', () => {
  assert.equal(hex(cbor.encode('')), '60');
  assert.equal(hex(cbor.encode('IETF')), '6449455446');
  assert.equal(hex(cbor.encode('\u00fc')), '62c3bc');
  assert.equal(hex(cbor.encode(new Uint8Array([1, 2, 3, 4]))), '4401020304');
  assert.equal(hex(cbor.encode(true)), 'f5');
  assert.equal(hex(cbor.encode(false)), 'f4');
  assert.equal(hex(cbor.encode(null)), 'f6');
  assert.equal(hex(cbor.encode([1, 2, 3])), '83010203');
  assert.equal(hex(cbor.encode({})), 'a0');
  assert.equal(hex(cbor.encode({ a: 1, b: [2, 3] })), 'a26161016162820203');
});

test('long byte strings use the right head size', () => {
  const b = new Uint8Array(300);
  const e = cbor.encode(b);
  assert.equal(hex(e.subarray(0, 3)), '59012c');
  assert.equal(e.length, 303);
});

test('skips undefined map values; rejects floats and unsafe ints', () => {
  assert.equal(hex(cbor.encode({ a: 1, b: undefined })), 'a1616101');
  assert.throws(() => cbor.encode(1.5), /floats/);
  assert.throws(() => cbor.encode(2 ** 60), /out of range/);
});

test('decodes what it encodes (round trip)', () => {
  const v = { image: 0, len: 234968, off: 0, sha: new Uint8Array(32).fill(7), data: new Uint8Array([9, 8, 7]), n: -5, ok: true, nil: null, s: 'héllo', arr: [1, 'x', [2]] };
  assert.deepEqual(cbor.decode(cbor.encode(v)), v);
});

test('decodes floats, tags and indefinite-length items', () => {
  assert.equal(cbor.decode(Uint8Array.from([0xf9, 0x3c, 0x00])), 1.0);
  assert.equal(cbor.decode(Uint8Array.from([0xf9, 0xc4, 0x00])), -4.0);
  assert.equal(cbor.decode(Uint8Array.from(Buffer.from('fb3ff199999999999a', 'hex'))), 1.1);
  assert.equal(cbor.decode(Uint8Array.from(Buffer.from('fa47c35000', 'hex'))), 100000.0);
  assert.equal(cbor.decode(Uint8Array.from(Buffer.from('c11a514b67b0', 'hex'))), 1363896240); // tag 1 ignored
  assert.deepEqual(cbor.decode(Uint8Array.from(Buffer.from('9f018202039f0405ffff', 'hex'))), [1, [2, 3], [4, 5]]);
  assert.deepEqual(cbor.decode(Uint8Array.from(Buffer.from('bf61610161629f0203ffff', 'hex'))), { a: 1, b: [2, 3] });
  assert.equal(cbor.decode(Uint8Array.from(Buffer.from('7f657374726561646d696e67ff', 'hex'))), 'streaming');
});

test('decodes a real Zephyr image-state response shape', () => {
  // {"images":[{"slot":0,"version":"4.0.0","hash":h32,"bootable":true,"pending":false,"confirmed":false,"active":true,"permanent":false}],"splitStatus":0}
  const o = {
    images: [{ slot: 0, version: '4.0.0', hash: new Uint8Array(32).fill(1), bootable: true, pending: false, confirmed: false, active: true, permanent: false }],
    splitStatus: 0,
  };
  assert.deepEqual(cbor.decode(cbor.encode(o)), o);
});

test('throws on truncated input', () => {
  assert.throws(() => cbor.decode(Uint8Array.from([0x19, 0x01])), /truncated/);
  assert.throws(() => cbor.decode(Uint8Array.from([0x44, 1, 2])), /truncated/);
  assert.throws(() => cbor.decode(Uint8Array.from([0xa1, 0x61])), /truncated/);
});

test('encodedLength matches encode().length', () => {
  const v = { a: new Uint8Array(70), b: 'zz', c: 123456 };
  assert.equal(cbor.encodedLength(v), cbor.encode(v).length);
});
