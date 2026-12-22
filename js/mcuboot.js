/*
 * MCUboot image inspection: header, TLVs (SHA-256 hash, signature type),
 * and pre-upload validation. Layout (little-endian):
 *   struct image_header { u32 magic; u32 load_addr; u16 hdr_size; u16 protect_tlv_size;
 *                         u32 img_size; u32 flags; u8 major,minor; u16 revision; u32 build; u32 pad }
 *   image: [header (hdr_size)] [body (img_size)] [protected TLVs] [TLV info 0x6907 + entries]
 *   TLV entry: u8 type, u8 pad, u16 len, value
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.Affixos = root.Affixos || {}; root.Affixos.mcuboot = api; }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const IMAGE_MAGIC = 0x96f3b83d;
  const TLV_INFO_MAGIC = 0x6907;
  const TLV_PROT_INFO_MAGIC = 0x6908;
  const TLV = { SHA256: 0x10, RSA2048_PSS: 0x20, ECDSA224: 0x21, ECDSA_SIG: 0x22, RSA3072_PSS: 0x23, ED25519: 0x24 };
  const SIG_TYPES = { 0x20: 'RSA-2048', 0x21: 'ECDSA-P224', 0x22: 'ECDSA-P256', 0x23: 'RSA-3072', 0x24: 'ED25519' };
  const IMAGE_F_NON_BOOTABLE = 0x10;

  // LC13/LC14 flash layout (UWB-Firmware docs/DFU.md): slot1 = 0x85000..0xFE000.
  const SLOT1_SIZE = 0x79000;
  const MIN_HEADER = 32;

  function parseHeader(bytes) {
    if (!bytes || bytes.length < MIN_HEADER) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== IMAGE_MAGIC) return null;
    const version = {
      major: dv.getUint8(20), minor: dv.getUint8(21),
      revision: dv.getUint16(22, true), build: dv.getUint32(24, true),
    };
    return {
      magic: dv.getUint32(0, true), loadAddr: dv.getUint32(4, true),
      hdrSize: dv.getUint16(8, true), protectedTlvSize: dv.getUint16(10, true),
      imgSize: dv.getUint32(12, true), flags: dv.getUint32(16, true),
      version, versionString: formatVersion(version),
    };
  }

  /** Same format Zephyr's img_mgmt reports ("4.0.0", "+build" only when non-zero). */
  function formatVersion(v) {
    return v.major + '.' + v.minor + '.' + v.revision + (v.build ? '+' + v.build : '');
  }

  function parseTlvs(bytes, hdr) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = { hash: null, signatures: [], tlvs: [], totalSize: 0, error: null };
    let off = hdr.hdrSize + hdr.imgSize;
    // Optional protected area first.
    let areas = [];
    if (off + 4 <= bytes.length && dv.getUint16(off, true) === TLV_PROT_INFO_MAGIC) {
      areas.push({ start: off, len: dv.getUint16(off + 2, true) });
      off += dv.getUint16(off + 2, true);
    }
    if (off + 4 > bytes.length || dv.getUint16(off, true) !== TLV_INFO_MAGIC) {
      out.error = 'TLV area (0x6907) not found after the image body';
      return out;
    }
    areas.push({ start: off, len: dv.getUint16(off + 2, true) });
    out.totalSize = off + dv.getUint16(off + 2, true);
    if (out.totalSize > bytes.length) { out.error = 'TLV area runs past the end of the file (truncated?)'; return out; }
    for (const a of areas) {
      let p = a.start + 4;
      const end = a.start + a.len;
      while (p + 4 <= end) {
        const type = bytes[p], len = dv.getUint16(p + 2, true);
        if (p + 4 + len > end) { out.error = 'Malformed TLV entry'; return out; }
        const value = bytes.subarray(p + 4, p + 4 + len);
        out.tlvs.push({ type, len });
        if (type === TLV.SHA256 && len === 32) out.hash = value.slice();
        else if (SIG_TYPES[type]) out.signatures.push(SIG_TYPES[type]);
        p += 4 + len;
      }
    }
    return out;
  }

  /**
   * Validate an image file before upload.
   * Returns { ok, errors[], warnings[], header, hash, signatures, size }.
   * errors => do not upload.
   */
  function validateImage(bytes, { maxSize = SLOT1_SIZE } = {}) {
    const res = { ok: false, errors: [], warnings: [], header: null, hash: null, signatures: [], size: bytes ? bytes.length : 0 };
    if (!bytes || bytes.length === 0) { res.errors.push('The file is empty.'); return res; }

    if (bytes[0] === 0x3a) { // ':' => Intel HEX
      res.errors.push('This looks like an Intel HEX file. Upload the signed binary (zephyr.signed.bin), not a .hex.');
      return res;
    }
    const hdr = parseHeader(bytes);
    if (!hdr) {
      const sp = bytes.length >= 4 ? (new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)) : 0;
      if ((sp >>> 24) === 0x20) {
        res.errors.push('This looks like a raw, unsigned zephyr.bin (no MCUboot header). Upload build_*/zephyr/zephyr.signed.bin instead.');
      } else {
        res.errors.push('Not an MCUboot image: header magic 0x96f3b83d not found at the start of the file.');
      }
      return res;
    }
    res.header = hdr;

    if (hdr.hdrSize < MIN_HEADER || hdr.hdrSize > 0x1000) res.errors.push('Implausible MCUboot header size 0x' + hdr.hdrSize.toString(16) + '.');
    if (hdr.flags & IMAGE_F_NON_BOOTABLE) res.errors.push('Image is flagged non-bootable.');
    if (bytes.length > maxSize) {
      res.errors.push('Image is ' + bytes.length + ' bytes but the upload slot holds at most ' + maxSize + ' bytes (0x' + maxSize.toString(16) + ').');
    }
    const bodyEnd = hdr.hdrSize + hdr.imgSize;
    if (bodyEnd > bytes.length) {
      res.errors.push('File is truncated: header says ' + bodyEnd + ' bytes of image, file has ' + bytes.length + '.');
    }
    if (res.errors.length) return res;

    const tlv = parseTlvs(bytes, hdr);
    if (tlv.error) { res.errors.push(tlv.error + '. Was the image signed (imgtool sign)?'); return res; }
    res.hash = tlv.hash;
    res.signatures = tlv.signatures;
    if (!tlv.hash) res.errors.push('Image has no SHA-256 TLV.');
    if (!tlv.signatures.length) res.errors.push('Image has no signature TLV; MCUboot will reject it. Use zephyr.signed.bin.');
    if (bytes.length > tlv.totalSize) res.warnings.push((bytes.length - tlv.totalSize) + ' unexpected trailing bytes after the TLV area.');
    if (hdr.hdrSize + 4 <= bytes.length) {
      const sp = new DataView(bytes.buffer, bytes.byteOffset + hdr.hdrSize, 4).getUint32(0, true);
      if ((sp >>> 24) !== 0x20) res.warnings.push('Initial stack pointer 0x' + sp.toString(16) + ' is not in RAM (0x20xxxxxx); is this firmware for the right board?');
    }
    res.ok = res.errors.length === 0;
    return res;
  }

  return {
    IMAGE_MAGIC, TLV, SLOT1_SIZE, parseHeader, formatVersion, parseTlvs, validateImage,
  };
});
