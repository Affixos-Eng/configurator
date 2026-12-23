'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cbor = require('../js/cbor.js');
const smp = require('../js/smp.js');

test('constants are the standard SMP GATT UUIDs', () => {
  assert.equal(smp.SMP_SERVICE_UUID, '8d53dc1d-1db7-4cd3-868b-8a527460aa84');
  assert.equal(smp.SMP_CHAR_UUID, 'da2e7828-fbce-4e01-ae9e-261174997c48');
});

test('header layout: op, flags, big-endian len/group, seq, id', () => {
  const h = smp.buildHeader({ op: smp.OP.WRITE, group: smp.GROUP.IMG, id: smp.IMG_ID.UPLOAD, seq: 7, len: 0x0123 });
  assert.deepEqual(Array.from(h), [2, 0, 0x01, 0x23, 0, 1, 7, 1]);
  assert.deepEqual(smp.parseHeader(h), { op: 2, version: 0, flags: 0, len: 0x123, group: 1, seq: 7, id: 1 });
});

test('header carries the version bits', () => {
  const h = smp.buildHeader({ op: 3, group: 1, id: 0, seq: 0, len: 0, version: 1 });
  assert.equal(h[0], 0x0b);
  assert.equal(smp.parseHeader(h).op, 3);
  assert.equal(smp.parseHeader(h).version, 1);
});

test('encodeFrame: image list read request is byte-exact (matches mcumgr-cli)', () => {
  const f = smp.encodeFrame({ op: smp.OP.READ, group: smp.GROUP.IMG, id: smp.IMG_ID.STATE, seq: 0 }, {});
  assert.equal(Buffer.from(f).toString('hex'), '0000000100010000' + 'a0');
  // payload length field = 1 (just the empty map)
  assert.equal(f[3], 1);
});

test('encodeFrame: os reset', () => {
  const f = smp.encodeFrame({ op: smp.OP.WRITE, group: smp.GROUP.OS, id: smp.OS_ID.RESET, seq: 9 }, {});
  assert.equal(Buffer.from(f).toString('hex'), '0200000100000905a0');
});

test('fragment splits and reassembles to the same bytes', () => {
  const frame = smp.encodeFrame({ op: 2, group: 1, id: 1, seq: 1 }, { off: 0, data: new Uint8Array(500).fill(3) });
  const parts = smp.fragment(frame, 140);
  assert.ok(parts.every((p) => p.length <= 140));
  assert.equal(parts.length, Math.ceil(frame.length / 140));
  const joined = Buffer.concat(parts.map((p) => Buffer.from(p)));
  assert.deepEqual(new Uint8Array(joined), frame);
  assert.throws(() => smp.fragment(frame, 0));
});

test('FrameReassembler: handles split notifications and back-to-back frames', () => {
  const a = smp.encodeFrame({ op: 3, group: 1, id: 1, seq: 1 }, { rc: 0, off: 100 });
  const b = smp.encodeFrame({ op: 3, group: 1, id: 1, seq: 2 }, { rc: 0, off: 200 });
  const r = new smp.FrameReassembler();
  const all = new Uint8Array([...a, ...b]);
  const out = [];
  for (let i = 0; i < all.length; i += 5) out.push(...r.push(all.subarray(i, i + 5)));
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((f) => f.payload.off), [100, 200]);
  assert.deepEqual(out.map((f) => f.header.seq), [1, 2]);
  assert.equal(r.buf.length, 0);
});

test('FrameReassembler: reports implausible lengths as lost sync', () => {
  const r = new smp.FrameReassembler();
  assert.throws(() => r.push(Uint8Array.from([3, 0, 0xff, 0xff, 0, 1, 0, 1])), /Lost sync/);
});

test('checkResponse: rc and rsn become readable errors', () => {
  const mk = (payload, group = 1) => ({ header: { group }, payload, decodeError: null });
  assert.deepEqual(smp.checkResponse(mk({ rc: 0, off: 5 })), { rc: 0, off: 5 });
  assert.throws(() => smp.checkResponse(mk({ rc: 2 })), /out of memory/);
  assert.throws(() => smp.checkResponse(mk({ rc: 8 }, 1)), /not supported/);
  assert.throws(() => smp.checkResponse(mk({ rc: 3, rsn: 'bad hash' })), /invalid value.*bad hash/);
  assert.throws(() => smp.checkResponse(mk({ err: { group: 1, rc: 30 } })), /too large for the slot/);
  assert.throws(() => smp.checkResponse(mk({ rc: 8 }, 0)), /not supported/);
  assert.throws(() => smp.checkResponse({ header: {}, payload: null, decodeError: new Error('x') }), /decode/);
});

test('normalizeImageList: Zephyr 3.1 response (flags + hash)', () => {
  const hash = new Uint8Array(32).fill(0xcd);
  const l = smp.normalizeImageList({ images: [
    { slot: 0, version: '4.0.0', hash, bootable: true, pending: false, confirmed: true, active: true, permanent: false },
    { slot: 1, version: '4.0.1', hash, bootable: true, pending: true, confirmed: false, active: false, permanent: false },
  ], splitStatus: 0 });
  assert.equal(l.length, 2);
  assert.equal(l[0].image, 0);
  assert.equal(l[0].active, true);
  assert.equal(l[1].pending, true);
  assert.equal(l[1].hashHex, 'cd'.repeat(32));
  assert.deepEqual(smp.normalizeImageList({}), []);
});

// ── SmpClient with a fake transport ─────────────────────────────────────────
function loopback(handler, { writeSize = 20, notifySize = 20 } = {}) {
  let client;
  const rx = new smp.FrameReassembler();
  const writes = [];
  client = new smp.SmpClient({
    writeSize, timeoutMs: 200,
    write: async (bytes) => {
      writes.push(bytes.length);
      for (const f of rx.push(bytes)) {
        const rsp = smp.encodeFrame({ op: f.header.op + 1, group: f.header.group, id: f.header.id, seq: f.header.seq }, handler(f));
        setImmediate(() => { for (let i = 0; i < rsp.length; i += notifySize) client.onNotification(rsp.subarray(i, i + notifySize)); });
      }
    },
  });
  return { client, writes };
}

test('SmpClient: fragments requests, reassembles responses, matches seq', async () => {
  const { client, writes } = loopback((f) => ({ rc: 0, echo: f.payload.d }), { writeSize: 20, notifySize: 7 });
  const p = await client.request(smp.OP.WRITE, smp.GROUP.OS, smp.OS_ID.ECHO, { d: 'hello world, this is longer than twenty bytes' });
  assert.equal(p.echo, 'hello world, this is longer than twenty bytes');
  assert.ok(writes.length > 1 && writes.every((n) => n <= 20));
});

test('SmpClient: error rc rejects with SmpError', async () => {
  const { client } = loopback(() => ({ rc: 3, rsn: 'nope' }));
  await assert.rejects(client.request(0, 1, 0, {}), (e) => e instanceof smp.SmpError && e.rc === 3 && /nope/.test(e.message));
});

test('SmpClient: timeout is flagged', async () => {
  const client = new smp.SmpClient({ write: async () => {}, timeoutMs: 30 });
  await assert.rejects(client.request(0, 1, 0, {}), (e) => e.timeout === true && /No response/.test(e.message));
});

test('SmpClient: ignores stale sequence numbers; abortAll rejects pending', async () => {
  const client = new smp.SmpClient({ write: async () => {}, timeoutMs: 1000 });
  const p = client.request(0, 1, 0, {});
  client.onNotification(smp.encodeFrame({ op: 1, group: 1, id: 0, seq: 99 }, { rc: 0 })); // not ours
  client.abortAll(new Error('link dropped'));
  await assert.rejects(p, /link dropped/);
});

test('SmpClient: write failure rejects and clears pending', async () => {
  const client = new smp.SmpClient({ write: async () => { throw new Error('GATT write failed'); }, timeoutMs: 1000 });
  await assert.rejects(client.request(0, 1, 0, {}), /GATT write failed/);
  assert.equal(client.pending.size, 0);
});

test('commands: setPending sends hash+confirm; erase and reset target the right ids', async () => {
  const seen = [];
  const { client } = loopback((f) => { seen.push([f.header.group, f.header.id, f.header.op, f.payload]); return { rc: 0, images: [] }; }, { writeSize: 200, notifySize: 200 });
  const hash = new Uint8Array(32).fill(1);
  await smp.commands.imageSetPending(client, hash, false);
  await smp.commands.imageErase(client);
  await smp.commands.reset(client);
  await smp.commands.imageList(client);
  assert.deepEqual(seen[0].slice(0, 3), [1, 0, 2]);
  assert.equal(seen[0][3].confirm, false);
  assert.deepEqual(Array.from(seen[0][3].hash), Array.from(hash));
  assert.deepEqual(seen[1].slice(0, 3), [1, 5, 2]);
  assert.deepEqual(seen[2].slice(0, 3), [0, 5, 2]);
  assert.deepEqual(seen[3].slice(0, 3), [1, 0, 0]);
});

test('findImageByHash matches the slot with the same image hash (bytes or hex)', () => {
  const h0 = new Uint8Array(32).fill(0xab);
  const h1 = new Uint8Array(32).fill(0x01);
  const images = [
    { slot: 0, active: true, hashHex: smp.bytesToHex(h0) },
    { slot: 1, active: false, hashHex: smp.bytesToHex(h1) },
  ];
  assert.equal(smp.findImageByHash(images, h0).slot, 0);
  assert.equal(smp.findImageByHash(images, smp.bytesToHex(h1).toUpperCase()).slot, 1);
  assert.equal(smp.findImageByHash(images, new Uint8Array(32)), null);
  assert.equal(smp.findImageByHash(images, null), null);
  assert.equal(smp.findImageByHash([{ slot: 1, hashHex: '' }], h1), null);
});
