/*
 * Minimal CBOR (RFC 8949) encoder/decoder: the subset mcumgr/SMP needs.
 *
 * Encoder: unsigned/negative integers (up to 2^53), booleans, null,
 *          UTF-8 strings, byte strings (Uint8Array), arrays, maps (plain
 *          objects, insertion order preserved).
 * Decoder: everything above plus floats, tags (ignored), and
 *          indefinite-length strings/arrays/maps. Throws on truncated input.
 *
 * Works in browsers (window.Affixos.cbor) and Node (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.Affixos = root.Affixos || {}; root.Affixos.cbor = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const utf8enc = new TextEncoder();
  const utf8dec = new TextDecoder('utf-8', { fatal: false });

  function pushHead(major, n, out) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('CBOR: integer out of range: ' + n);
    const m = major << 5;
    if (n < 24) out.push(m | n);
    else if (n < 0x100) out.push(m | 24, n);
    else if (n < 0x10000) out.push(m | 25, n >> 8, n & 0xff);
    else if (n < 0x100000000) out.push(m | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
    else {
      const hi = Math.floor(n / 0x100000000);
      const lo = n >>> 0;
      out.push(m | 27,
        (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff,
        (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
    }
  }

  function pushItem(v, out) {
    if (v === null || v === undefined) { out.push(0xf6); return; }
    if (typeof v === 'boolean') { out.push(v ? 0xf5 : 0xf4); return; }
    if (typeof v === 'number') {
      if (!Number.isInteger(v)) throw new Error('CBOR: floats are not supported by the encoder');
      if (v >= 0) pushHead(0, v, out); else pushHead(1, -1 - v, out);
      return;
    }
    if (typeof v === 'string') {
      const b = utf8enc.encode(v);
      pushHead(3, b.length, out);
      for (let i = 0; i < b.length; i++) out.push(b[i]);
      return;
    }
    if (v instanceof Uint8Array) {
      pushHead(2, v.length, out);
      for (let i = 0; i < v.length; i++) out.push(v[i]);
      return;
    }
    if (Array.isArray(v)) {
      pushHead(4, v.length, out);
      for (const x of v) pushItem(x, out);
      return;
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v).filter((k) => v[k] !== undefined);
      pushHead(5, keys.length, out);
      for (const k of keys) { pushItem(k, out); pushItem(v[k], out); }
      return;
    }
    throw new Error('CBOR: unsupported type ' + typeof v);
  }

  function encode(value) {
    const out = [];
    pushItem(value, out);
    return Uint8Array.from(out);
  }

  /** Number of bytes encode(value) would produce (without keeping the result). */
  function encodedLength(value) {
    return encode(value).length;
  }

  function decode(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    let pos = 0;

    function need(n) {
      if (pos + n > bytes.length) throw new Error('CBOR: truncated input');
    }

    function readUint(info) {
      if (info < 24) return info;
      if (info === 24) { need(1); return bytes[pos++]; }
      if (info === 25) { need(2); const n = (bytes[pos] << 8) | bytes[pos + 1]; pos += 2; return n; }
      if (info === 26) {
        need(4);
        const n = bytes[pos] * 0x1000000 + (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3];
        pos += 4;
        return n;
      }
      if (info === 27) {
        need(8);
        const hi = bytes[pos] * 0x1000000 + (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3];
        const lo = bytes[pos + 4] * 0x1000000 + (bytes[pos + 5] << 16) + (bytes[pos + 6] << 8) + bytes[pos + 7];
        pos += 8;
        return hi * 0x100000000 + lo;
      }
      throw new Error('CBOR: bad additional info ' + info);
    }

    function half(h) {
      const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
      if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
      if (e === 31) return f ? NaN : s * Infinity;
      return s * Math.pow(2, e - 15) * (1 + f / 1024);
    }

    function item() {
      need(1);
      const ib = bytes[pos++];
      const major = ib >> 5, info = ib & 0x1f;

      if (major === 7) {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 25) { need(2); const h = (bytes[pos] << 8) | bytes[pos + 1]; pos += 2; return half(h); }
        if (info === 26) { need(4); const v = new DataView(bytes.buffer, bytes.byteOffset + pos, 4).getFloat32(0); pos += 4; return v; }
        if (info === 27) { need(8); const v = new DataView(bytes.buffer, bytes.byteOffset + pos, 8).getFloat64(0); pos += 8; return v; }
        if (info < 20) return info; // simple value
        throw new Error('CBOR: unsupported simple value ' + info);
      }

      if (info === 31) { // indefinite length
        if (major === 2 || major === 3) {
          const parts = [];
          while (true) {
            need(1);
            if (bytes[pos] === 0xff) { pos++; break; }
            const sub = item();
            parts.push(sub);
          }
          if (major === 3) return parts.join('');
          let total = 0; parts.forEach((p) => { total += p.length; });
          const r = new Uint8Array(total); let o = 0;
          parts.forEach((p) => { r.set(p, o); o += p.length; });
          return r;
        }
        if (major === 4) {
          const arr = [];
          while (true) { need(1); if (bytes[pos] === 0xff) { pos++; break; } arr.push(item()); }
          return arr;
        }
        if (major === 5) {
          const obj = {};
          while (true) { need(1); if (bytes[pos] === 0xff) { pos++; break; } const k = item(); obj[k] = item(); }
          return obj;
        }
        throw new Error('CBOR: bad indefinite-length major type ' + major);
      }

      const n = readUint(info);
      switch (major) {
        case 0: return n;
        case 1: return -1 - n;
        case 2: { need(n); const v = bytes.slice(pos, pos + n); pos += n; return v; }
        case 3: { need(n); const v = utf8dec.decode(bytes.subarray(pos, pos + n)); pos += n; return v; }
        case 4: { const a = []; for (let i = 0; i < n; i++) a.push(item()); return a; }
        case 5: { const o = {}; for (let i = 0; i < n; i++) { const k = item(); o[k] = item(); } return o; }
        case 6: return item(); // tag: ignore, return tagged value
        default: throw new Error('CBOR: bad major type ' + major);
      }
    }

    const value = item();
    return value;
  }

  return { encode, decode, encodedLength };
});
