'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mcu = require('../js/mcuboot.js');
const { makeImage } = require('./helpers.js');

test('IMAGE_MAGIC and slot size match the firmware', () => {
  assert.equal(mcu.IMAGE_MAGIC, 0x96f3b83d);
  assert.equal(mcu.SLOT1_SIZE, 0xFE000 - 0x85000);
});

test('parseHeader reads all fields', () => {
  const h = mcu.parseHeader(makeImage({ imgSize: 4096, version: [4, 1, 7, 12] }));
  assert.equal(h.hdrSize, 0x200);
  assert.equal(h.imgSize, 4096);
  assert.deepEqual(h.version, { major: 4, minor: 1, revision: 7, build: 12 });
  assert.equal(h.versionString, '4.1.7+12');
});

test('formatVersion matches Zephyr img_mgmt ("+build" only when non-zero)', () => {
  assert.equal(mcu.formatVersion({ major: 4, minor: 0, revision: 0, build: 0 }), '4.0.0');
  assert.equal(mcu.formatVersion({ major: 1, minor: 2, revision: 3, build: 4 }), '1.2.3+4');
});

test('parseHeader rejects bad magic / short files', () => {
  assert.equal(mcu.parseHeader(new Uint8Array(10)), null);
  assert.equal(mcu.parseHeader(makeImage({ magic: 0x12345678 })), null);
});

test('validateImage accepts a well-formed signed image', () => {
  const r = mcu.validateImage(makeImage());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.signatures, ['RSA-2048']);
  assert.equal(Buffer.from(r.hash).toString('hex'), 'ab'.repeat(32));
});

test('validateImage handles a protected TLV area', () => {
  const r = mcu.validateImage(makeImage({ protectedTlv: true }));
  assert.equal(r.ok, true);
});

test('validateImage explains a raw zephyr.bin', () => {
  const raw = new Uint8Array(2000); new DataView(raw.buffer).setUint32(0, 0x20040000, true);
  const r = mcu.validateImage(raw);
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /unsigned zephyr\.bin/);
});

test('validateImage explains a hex file and an empty file', () => {
  assert.match(mcu.validateImage(new TextEncoder().encode(':020000040000FA\n')).errors[0], /Intel HEX/);
  assert.match(mcu.validateImage(new Uint8Array(0)).errors[0], /empty/);
  assert.match(mcu.validateImage(new Uint8Array(64).fill(1)).errors[0], /magic/);
});

test('validateImage rejects truncated, unsigned, non-bootable and oversized images', () => {
  const good = makeImage();
  assert.match(mcu.validateImage(good.subarray(0, 700)).errors[0], /truncated/);
  assert.match(mcu.validateImage(good.subarray(0, 0x200 + 1000 + 10)).errors[0], /TLV/);
  assert.match(mcu.validateImage(makeImage({ sig: false })).errors.join(' '), /no signature/);
  assert.match(mcu.validateImage(makeImage({ hash: false })).errors.join(' '), /SHA-256/);
  assert.match(mcu.validateImage(makeImage({ flags: 0x10 })).errors[0], /non-bootable/);
  assert.match(mcu.validateImage(makeImage({ imgSize: 5000 }), { maxSize: 4000 }).errors[0], /at most 4000/);
});

test('validateImage warns on trailing bytes and odd stack pointer', () => {
  const r = mcu.validateImage(makeImage({ trailing: 16, sp: 0x08000000 }));
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 2);
});

test('real LC13/LC14 header + TLV fixture (zephyr.signed.bin v4.0.0)', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-tag.signed.meta.json'), 'utf8'));
  const file = new Uint8Array(m.fileSize);
  file.set(Buffer.from(m.headerHex, 'hex'), 0);
  file.set(Buffer.from(m.vectorHex, 'hex'), m.hdrSize);
  file.set(Buffer.from(m.tlvHex, 'hex'), m.hdrSize + m.imgSize);
  const r = mcu.validateImage(file);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(r.header.versionString, m.version);
  assert.equal(r.header.hdrSize, 0x200);
  assert.equal(Buffer.from(r.hash).toString('hex'), m.sha256TlvHex);
  assert.deepEqual(r.signatures, ['RSA-2048']);
});

test('optional: full sample .bin hash TLV equals SHA-256 of header+body', { skip: !process.env.WEBDFU_SAMPLE_BIN && !fs.existsSync(path.join(__dirname, 'fixtures', 'sample-tag.signed.bin')) }, () => {
  const p = process.env.WEBDFU_SAMPLE_BIN || path.join(__dirname, 'fixtures', 'sample-tag.signed.bin');
  const bytes = new Uint8Array(fs.readFileSync(p));
  const r = mcu.validateImage(bytes);
  assert.equal(r.ok, true);
  const calc = crypto.createHash('sha256').update(bytes.subarray(0, r.header.hdrSize + r.header.imgSize)).digest('hex');
  assert.equal(Buffer.from(r.hash).toString('hex'), calc);
});
