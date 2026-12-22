'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cbor = require('../js/cbor.js');
const smp = require('../js/smp.js');
const up = require('../js/upload.js');

test('buildUploadRequest: first chunk carries image/len/sha, later chunks only off/data', () => {
  const sha = new Uint8Array(32);
  const first = up.buildUploadRequest({ image: 0, total: 1000, off: 0, data: new Uint8Array(4), sha });
  assert.deepEqual(Object.keys(first), ['image', 'len', 'off', 'sha', 'data']);
  assert.equal(first.len, 1000);
  const next = up.buildUploadRequest({ total: 1000, off: 4, data: new Uint8Array(4) });
  assert.deepEqual(Object.keys(next), ['off', 'data']);
});

test('planChunk: frame never exceeds maxFrame and is as large as possible', () => {
  const sha = new Uint8Array(32);
  for (const maxFrame of [140, 256, 512, 1024, 2048, 2400]) {
    for (const off of [0, 1, 23, 24, 255, 256, 65535, 65536, 234000]) {
      const total = 240000;
      const n = up.planChunk({ total, off, sha: off === 0 ? sha : undefined, maxFrame });
      const req = up.buildUploadRequest({ total, off, sha: off === 0 ? sha : undefined, data: new Uint8Array(n) });
      const size = smp.HEADER_LEN + cbor.encodedLength(req);
      assert.ok(size <= maxFrame, `size ${size} > ${maxFrame} (off ${off})`);
      // one more byte would not fit
      const req2 = up.buildUploadRequest({ total, off, sha: off === 0 ? sha : undefined, data: new Uint8Array(n + 1) });
      assert.ok(smp.HEADER_LEN + cbor.encodedLength(req2) > maxFrame, `not maximal for ${maxFrame}/${off}`);
    }
  }
});

test('planChunk: last chunk is the remainder; zero when done', () => {
  assert.equal(up.planChunk({ total: 1000, off: 900, maxFrame: 2048 }), 100);
  assert.equal(up.planChunk({ total: 1000, off: 1000, maxFrame: 2048 }), 0);
});

// ── mock Zephyr img_mgmt server behind an SmpClient ─────────────────────────
function mockDevice({ slotSize = 0x79000, writeSize = 140, notifyMax = 498 - 3, behavior = {} } = {}) {
  const dev = { flash: null, expected: 0, len: 0, requests: [], maxFrameSeen: 0, shaSeen: null, erased: false };
  const rx = new smp.FrameReassembler();
  let client;
  client = new smp.SmpClient({
    writeSize, timeoutMs: 500,
    write: async (bytes) => {
      for (const f of rx.push(bytes)) {
        dev.maxFrameSeen = Math.max(dev.maxFrameSeen, smp.HEADER_LEN + f.header.len);
        const p = f.payload; let rsp;
        if (f.header.group === smp.GROUP.IMG && f.header.id === smp.IMG_ID.UPLOAD) {
          dev.requests.push(p);
          if (behavior.failAt !== undefined && p.off === behavior.failAt) rsp = { rc: 2 };
          else if (p.off === 0) {
            if (typeof p.len !== 'number' || p.image !== 0 || !(p.data instanceof Uint8Array)) rsp = { rc: 3 };
            else if (p.len > slotSize) rsp = { rc: 3, rsn: 'too large' };
            else { dev.flash = new Uint8Array(p.len); dev.len = p.len; dev.expected = 0; dev.shaSeen = p.sha; }
          }
          if (!rsp) {
            if (!dev.flash || p.off !== dev.expected) rsp = { rc: 3 }; // zephyr answers with the offset it wants (rc 0), mimic strictness only on garbage
            else { dev.flash.set(p.data, p.off); dev.expected += p.data.length; rsp = { rc: 0, off: dev.expected }; }
          }
          if (rsp.rc === 0 && behavior.dropReplies) rsp = null;
        } else rsp = { rc: 0 };
        if (rsp) {
          const out = smp.encodeFrame({ op: f.header.op + 1, group: f.header.group, id: f.header.id, seq: f.header.seq }, rsp);
          if (out.length - 0 > notifyMax + 8) continue;
          setImmediate(() => { for (let i = 0; i < out.length; i += 20) client.onNotification(out.subarray(i, i + 20)); });
        }
      }
    },
  });
  return { dev, client };
}

function blob(n) { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 7 + 3) & 0xff; return b; }

test('uploadImage: transfers an image-sized blob intact with 140 B writes / 2048 B frames', async () => {
  const bytes = blob(234968);
  const { dev, client } = mockDevice();
  const progress = [];
  const sha = new Uint8Array(32).fill(5);
  const r = await up.uploadImage(client, bytes, { maxFrame: 2048, sha, onProgress: (p) => progress.push(p) });
  assert.equal(r.bytes, bytes.length);
  assert.deepEqual(Buffer.from(dev.flash), Buffer.from(bytes));
  assert.ok(dev.maxFrameSeen <= 2048);
  assert.deepEqual(Array.from(dev.shaSeen), Array.from(sha));
  assert.equal(dev.requests[0].image, 0);
  assert.equal(dev.requests[0].len, bytes.length);
  assert.ok(r.requests >= Math.ceil(bytes.length / 2048));
  // progress is monotonic and finishes at 100 %
  assert.equal(progress[0].off, 0);
  assert.equal(progress.at(-1).off, bytes.length);
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].off >= progress[i - 1].off);
});

test('uploadImage: small frames (256 B) still work and respect the limit', async () => {
  const bytes = blob(5000);
  const { dev, client } = mockDevice({ writeSize: 20 });
  await up.uploadImage(client, bytes, { maxFrame: 256 });
  assert.deepEqual(Buffer.from(dev.flash), Buffer.from(bytes));
  assert.ok(dev.maxFrameSeen <= 256);
});

test('uploadImage: device error rc surfaces with its message', async () => {
  const { client } = mockDevice({ behavior: { failAt: 0 } });
  await assert.rejects(up.uploadImage(client, blob(3000), { maxFrame: 512 }), /out of memory.*rc=2/);
});

test('uploadImage: oversized image is rejected by the device', async () => {
  const { client } = mockDevice({ slotSize: 1000 });
  await assert.rejects(up.uploadImage(client, blob(3000), { maxFrame: 512 }), /too large/);
});

test('uploadImage: lost replies produce a timeout error', async () => {
  const { client } = mockDevice({ behavior: { dropReplies: true } });
  await assert.rejects(up.uploadImage(client, blob(3000), { maxFrame: 512, firstTimeoutMs: 50, timeoutMs: 50 }), (e) => e.timeout === true);
});

test('uploadImage: abort signal stops between chunks', async () => {
  const { client } = mockDevice();
  const ctl = new AbortController();
  await assert.rejects(up.uploadImage(client, blob(20000), {
    maxFrame: 512, signal: ctl.signal, onProgress: (p) => { if (p.off > 2000) ctl.abort(); },
  }), (e) => e.name === 'AbortError');
});

test('uploadImage: stalls (device never advances) give up', async () => {
  const stub = { request: async () => ({ off: 0 }) };
  await assert.rejects(up.uploadImage(stub, blob(100), { maxFrame: 256 }), /no progress/);
});

test('uploadImage: device offset beyond image is an error; resume from device offset works', async () => {
  await assert.rejects(up.uploadImage({ request: async () => ({ off: 999 }) }, blob(100), { maxFrame: 256 }), /beyond/);
  const offs = [];
  const stub = { request: async (op, g, id, req) => { offs.push(req.off); return { off: Math.min(100, req.off + 40) }; } };
  await up.uploadImage(stub, blob(100), { maxFrame: 256 });
  assert.deepEqual(offs, [0, 40, 80]);
});
