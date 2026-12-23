/*
 * mcumgr SMP (Simple Management Protocol) framing + a small request client.
 *
 * Frame = 8-byte header + CBOR map payload:
 *   [0] op (bits 0-2) | version (bits 3-4)   [1] flags
 *   [2..3] payload length (big-endian)       [4..5] group id (big-endian)
 *   [6] sequence number                      [7] command id
 *
 * Transport-agnostic: SmpClient takes a `write(Uint8Array)` function and is
 * fed notification bytes via onNotification(). Browser: window.Affixos.smp,
 * Node: module.exports.
 */
(function (root, factory) {
  const cbor = (typeof module === 'object' && module.exports) ? require('./cbor.js') : root.Affixos.cbor;
  const api = factory(cbor);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.Affixos = root.Affixos || {}; root.Affixos.smp = api; }
})(typeof self !== 'undefined' ? self : this, function (cbor) {
  'use strict';

  const SMP_SERVICE_UUID = '8d53dc1d-1db7-4cd3-868b-8a527460aa84';
  const SMP_CHAR_UUID = 'da2e7828-fbce-4e01-ae9e-261174997c48';

  const OP = { READ: 0, READ_RSP: 1, WRITE: 2, WRITE_RSP: 3 };
  const GROUP = { OS: 0, IMG: 1, STAT: 2, CONFIG: 3, LOG: 4, CRASH: 5, SPLIT: 6, RUN: 7, FS: 8, SHELL: 9 };
  const OS_ID = { ECHO: 0, TASKSTAT: 2, MPSTAT: 3, DATETIME: 4, RESET: 5 };
  const IMG_ID = { STATE: 0, UPLOAD: 1, FILE: 2, CORELIST: 3, CORELOAD: 4, ERASE: 5 };

  const HEADER_LEN = 8;
  const MAX_PAYLOAD = 0xffff;
  // Sanity bound when reassembling responses; anything bigger means we lost sync.
  const MAX_SANE_FRAME = 16 * 1024;

  const MGMT_RC = {
    0: 'OK', 1: 'unknown error', 2: 'out of memory on the device', 3: 'invalid value',
    4: 'timeout on the device', 5: 'no such entry', 6: 'bad state', 7: 'response too large for the device buffer',
    8: 'command not supported by this firmware', 9: 'corrupt data', 10: 'device busy',
    11: 'access denied', 12: 'client too old', 13: 'client too new',
  };
  // SMP v2 per-group error codes for the image group (Zephyr >= 3.2 numbering).
  const IMG_RC = {
    1: 'unknown image error', 2: 'flash configuration query failed', 3: 'no image in slot', 4: 'image has no TLVs',
    5: 'invalid TLV', 6: 'multiple hashes in image', 7: 'invalid TLV size', 8: 'hash not found',
    9: 'no free slot', 10: 'flash open failed', 11: 'flash read failed', 12: 'flash write failed',
    13: 'flash erase failed', 14: 'invalid slot', 15: 'no free memory', 16: 'flash context already set',
    17: 'flash context not set', 18: 'flash area device missing', 19: 'invalid page offset', 20: 'invalid offset',
    21: 'invalid length', 22: 'invalid image header', 23: 'invalid image header magic', 24: 'invalid hash',
    25: 'invalid flash address', 26: 'version read failed', 27: 'current version is newer',
    28: 'an image is already pending', 29: 'invalid image vector table', 30: 'image too large for the slot',
    31: 'image data overrun',
  };

  class SmpError extends Error {
    constructor(message, info) {
      super(message);
      this.name = 'SmpError';
      Object.assign(this, info || {});
    }
  }

  // `v2` = the error came from an SMP v2 {"err": {"group", "rc"}} map, whose rc
  // is group-specific. A plain v1 {"rc": n} (Zephyr 3.1 firmware) is a generic mgmt code.
  function describeError(rc, group, rsn, v2) {
    let text;
    if (v2 && group === GROUP.IMG && IMG_RC[rc]) text = IMG_RC[rc];
    else text = MGMT_RC[rc] || ('error code ' + rc);
    return 'Device rejected the request: ' + text + ' (rc=' + rc + (rsn ? ', ' + rsn : '') + ')';
  }

  function buildHeader({ op, group, id, seq, len, flags = 0, version = 0 }) {
    if (len > MAX_PAYLOAD) throw new Error('SMP payload too large: ' + len);
    const h = new Uint8Array(HEADER_LEN);
    h[0] = (op & 0x07) | ((version & 0x03) << 3);
    h[1] = flags & 0xff;
    h[2] = (len >> 8) & 0xff; h[3] = len & 0xff;
    h[4] = (group >> 8) & 0xff; h[5] = group & 0xff;
    h[6] = seq & 0xff;
    h[7] = id & 0xff;
    return h;
  }

  function parseHeader(b) {
    if (b.length < HEADER_LEN) throw new Error('SMP: header needs 8 bytes, got ' + b.length);
    return {
      op: b[0] & 0x07, version: (b[0] >> 3) & 0x03, flags: b[1],
      len: (b[2] << 8) | b[3], group: (b[4] << 8) | b[5], seq: b[6], id: b[7],
    };
  }

  function encodeFrame({ op, group, id, seq }, payloadObj) {
    const payload = cbor.encode(payloadObj === undefined ? {} : payloadObj);
    const frame = new Uint8Array(HEADER_LEN + payload.length);
    frame.set(buildHeader({ op, group, id, seq, len: payload.length }), 0);
    frame.set(payload, HEADER_LEN);
    return frame;
  }

  /** Split a frame into <= writeSize pieces (the device reassembles them). */
  function fragment(frame, writeSize) {
    if (!(writeSize >= 1)) throw new Error('writeSize must be >= 1');
    const out = [];
    for (let off = 0; off < frame.length; off += writeSize) out.push(frame.subarray(off, Math.min(off + writeSize, frame.length)));
    return out;
  }

  /** Reassembles notification fragments into complete SMP frames. */
  class FrameReassembler {
    constructor() { this.buf = new Uint8Array(0); }
    reset() { this.buf = new Uint8Array(0); }
    push(chunk) {
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf, 0); merged.set(chunk, this.buf.length);
      this.buf = merged;
      const frames = [];
      while (this.buf.length >= HEADER_LEN) {
        const header = parseHeader(this.buf);
        if (HEADER_LEN + header.len > MAX_SANE_FRAME) {
          this.reset();
          throw new SmpError('Lost sync with the device (implausible response length ' + header.len + ')');
        }
        if (this.buf.length < HEADER_LEN + header.len) break;
        const body = this.buf.slice(HEADER_LEN, HEADER_LEN + header.len);
        this.buf = this.buf.slice(HEADER_LEN + header.len);
        let payload = {}, decodeError = null;
        if (header.len) {
          try { payload = cbor.decode(body); } catch (e) { decodeError = e; payload = null; }
        }
        frames.push({ header, payload, decodeError });
      }
      return frames;
    }
  }

  function checkResponse(frame) {
    if (frame.decodeError) throw new SmpError('Could not decode device response: ' + frame.decodeError.message, { frame });
    const p = frame.payload || {};
    // SMP v2: {"err": {"group": g, "rc": n}}; v1: {"rc": n}
    if (p.err && typeof p.err === 'object' && typeof p.err.rc === 'number' && p.err.rc !== 0) {
      throw new SmpError(describeError(p.err.rc, p.err.group, p.rsn, true), { rc: p.err.rc, group: p.err.group, rsn: p.rsn });
    }
    if (typeof p.rc === 'number' && p.rc !== 0) {
      throw new SmpError(describeError(p.rc, frame.header.group, p.rsn), { rc: p.rc, group: frame.header.group, rsn: p.rsn });
    }
    return p;
  }

  /**
   * Request/response client. One request in flight at a time is the norm
   * (the firmware processes SMP on a single workqueue), but responses are
   * matched by sequence number so stale replies are ignored.
   */
  class SmpClient {
    constructor({ write, writeSize = 140, timeoutMs = 15000 }) {
      this.write = write;
      this.writeSize = writeSize;
      this.timeoutMs = timeoutMs;
      this.seq = 0;
      this.pending = new Map();
      this.reasm = new FrameReassembler();
    }

    onNotification(bytes) {
      let frames;
      try { frames = this.reasm.push(bytes); } catch (e) { this.abortAll(e); return; }
      for (const f of frames) {
        const p = this.pending.get(f.header.seq);
        if (!p) continue; // stale / unsolicited
        this.pending.delete(f.header.seq);
        clearTimeout(p.timer);
        p.resolve(f);
      }
    }

    abortAll(err) {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
      this.pending.clear();
      this.reasm.reset();
    }

    /** Send a request; resolves to the decoded payload (throws SmpError on rc != 0). */
    async request(op, group, id, payloadObj, { timeoutMs } = {}) {
      const seq = this.seq = (this.seq + 1) & 0xff;
      const frame = encodeFrame({ op, group, id, seq }, payloadObj);
      const ms = timeoutMs || this.timeoutMs;
      const response = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(seq);
          reject(new SmpError('No response from the device within ' + Math.round(ms / 1000) + ' s', { timeout: true }));
        }, ms);
        this.pending.set(seq, { resolve, reject, timer });
      });
      response.catch(() => {}); // avoid unhandled rejection if write() throws first
      try {
        for (const piece of fragment(frame, this.writeSize)) await this.write(piece);
      } catch (e) {
        const p = this.pending.get(seq);
        if (p) { clearTimeout(p.timer); this.pending.delete(seq); }
        throw e;
      }
      return checkResponse(await response);
    }
  }

  // ── image / os command helpers ─────────────────────────────────────────────
  function bytesToHex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }

  function normalizeImageList(payload) {
    const list = (payload && payload.images) || [];
    return list.map((i) => ({
      image: typeof i.image === 'number' ? i.image : 0,
      slot: typeof i.slot === 'number' ? i.slot : 0,
      version: i.version || '?',
      hash: i.hash instanceof Uint8Array ? i.hash : null,
      hashHex: i.hash instanceof Uint8Array ? bytesToHex(i.hash) : '',
      bootable: i.bootable === true, // absent => false (frugal lists omit false flags)
      pending: !!i.pending, confirmed: !!i.confirmed, active: !!i.active, permanent: !!i.permanent,
    }));
  }

  /**
   * The image-list entry (from normalizeImageList) whose hash equals `hash`
   * (Uint8Array or hex string), or null. Used to spot an upload that is
   * byte-for-byte the firmware already running: MCUboot's image hash covers
   * header + payload but not the signature, so a re-signed copy of the same
   * build has the same hash as slot 0.
   */
  function findImageByHash(images, hash) {
    if (!hash || !images) return null;
    const hex = typeof hash === 'string' ? hash.toLowerCase() : bytesToHex(hash);
    return images.find((i) => i.hashHex && i.hashHex.toLowerCase() === hex) || null;
  }

  const commands = {
    imageList: (c, opts) => c.request(OP.READ, GROUP.IMG, IMG_ID.STATE, {}, opts).then(normalizeImageList),
    /** Mark an image for install on next boot. confirm=false => "test", true => permanent. */
    imageSetPending: (c, hash, confirm, opts) =>
      c.request(OP.WRITE, GROUP.IMG, IMG_ID.STATE, { hash, confirm: !!confirm }, opts).then(normalizeImageList),
    /** Confirm the running image (no hash). */
    imageConfirm: (c, opts) =>
      c.request(OP.WRITE, GROUP.IMG, IMG_ID.STATE, { confirm: true }, opts).then(normalizeImageList),
    imageErase: (c, opts) => c.request(OP.WRITE, GROUP.IMG, IMG_ID.ERASE, {}, opts),
    reset: (c, opts) => c.request(OP.WRITE, GROUP.OS, OS_ID.RESET, {}, opts),
    echo: (c, text, opts) => c.request(OP.WRITE, GROUP.OS, OS_ID.ECHO, { d: text }, opts),
  };

  return {
    SMP_SERVICE_UUID, SMP_CHAR_UUID, OP, GROUP, OS_ID, IMG_ID, HEADER_LEN, MGMT_RC, IMG_RC,
    SmpError, describeError, buildHeader, parseHeader, encodeFrame, fragment,
    FrameReassembler, SmpClient, checkResponse, normalizeImageList, bytesToHex, findImageByHash, commands,
  };
});
