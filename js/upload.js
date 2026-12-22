/*
 * Image upload over SMP (img group, id 1): chunk planning + upload loop.
 *
 * Request shape (mcumgr image upload):
 *   first chunk : { image, len, off:0, sha, data }
 *   later chunks: { off, data }
 * Response: { rc:0, off:<next offset the device expects> }
 * The device's `off` is authoritative (this also gives resume for free).
 */
(function (root, factory) {
  const smp = (typeof module === 'object' && module.exports) ? require('./smp.js') : root.Affixos.smp;
  const cbor = (typeof module === 'object' && module.exports) ? require('./cbor.js') : root.Affixos.cbor;
  const api = factory(smp, cbor);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.Affixos = root.Affixos || {}; root.Affixos.upload = api; }
})(typeof self !== 'undefined' ? self : this, function (smp, cbor) {
  'use strict';

  // Firmware CONFIG_MCUMGR_BUF_SIZE is 2475; keep a safety margin.
  const MAX_FRAME_LIMIT = 2400;
  const MIN_FRAME = 128;

  function bstrHeadLen(n) { return n < 24 ? 1 : n < 256 ? 2 : n < 65536 ? 3 : 5; }

  /** Build the upload request object for the chunk at `off`. */
  function buildUploadRequest({ image = 0, total, off, data, sha }) {
    if (off === 0) {
      const r = { image, len: total, off: 0 };
      if (sha) r.sha = sha;
      r.data = data;
      return r;
    }
    return { off, data };
  }

  /**
   * Largest data length such that the whole SMP frame (8-byte header + CBOR)
   * is <= maxFrame, for the chunk starting at `off`.
   */
  function planChunk({ image = 0, total, off, sha, maxFrame }) {
    const remaining = total - off;
    if (remaining <= 0) return 0;
    const empty = buildUploadRequest({ image, total, off, data: new Uint8Array(0), sha });
    // frame size with zero data bytes (bstr head for 0 bytes is 1 byte)
    const base = smp.HEADER_LEN + cbor.encodedLength(empty) - 1;
    let n = Math.min(remaining, maxFrame - base);
    while (n > 0 && base + bstrHeadLen(n) + n > maxFrame) n--;
    if (n <= 0) throw new Error('maxFrame ' + maxFrame + ' too small for an upload request');
    return n;
  }

  /**
   * Upload `bytes` to the device.
   * opts: { image, maxFrame, sha, onProgress, signal, firstTimeoutMs, timeoutMs, now }
   * Resolves with { bytes, seconds, requests }.
   */
  async function uploadImage(client, bytes, opts = {}) {
    const {
      image = 0, sha = null, onProgress = () => {}, signal = null,
      firstTimeoutMs = 60000, timeoutMs = 30000, now = () => Date.now(),
    } = opts;
    const maxFrame = Math.max(MIN_FRAME, Math.min(MAX_FRAME_LIMIT, opts.maxFrame || 2048));
    const total = bytes.length;
    const t0 = now();
    let off = 0, requests = 0, stalls = 0;

    onProgress({ off: 0, total, bytesPerSec: 0, etaSec: null });
    while (off < total) {
      if (signal && signal.aborted) {
        const e = new Error('Upload cancelled'); e.name = 'AbortError'; throw e;
      }
      const n = planChunk({ image, total, off, sha, maxFrame });
      const req = buildUploadRequest({ image, total, off, sha, data: bytes.subarray(off, off + n) });
      const rsp = await client.request(smp.OP.WRITE, smp.GROUP.IMG, smp.IMG_ID.UPLOAD, req,
        { timeoutMs: off === 0 ? firstTimeoutMs : timeoutMs });
      requests++;
      if (typeof rsp.off !== 'number') throw new smp.SmpError('Device upload reply had no offset');
      if (rsp.off > total) throw new smp.SmpError('Device reported offset ' + rsp.off + ' beyond the image size ' + total);
      if (rsp.off === off) {
        // No progress; allow a couple of retries then give up.
        if (++stalls > 3) throw new smp.SmpError('Upload made no progress at offset ' + off);
      } else {
        stalls = 0;
      }
      off = rsp.off;
      const secs = Math.max((now() - t0) / 1000, 0.001);
      const bps = off / secs;
      onProgress({ off, total, bytesPerSec: bps, etaSec: bps > 0 ? (total - off) / bps : null });
    }
    return { bytes: total, seconds: (now() - t0) / 1000, requests };
  }

  return { MAX_FRAME_LIMIT, buildUploadRequest, planChunk, uploadImage };
});
