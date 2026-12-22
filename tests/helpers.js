'use strict';
// Builds synthetic MCUboot images for tests.
function le16(n) { return [n & 0xff, (n >> 8) & 0xff]; }
function le32(n) { return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]; }

function makeImage({ imgSize = 1000, hdrSize = 0x200, version = [4, 0, 0, 0], flags = 0, sig = true, hash = true,
  magic = 0x96f3b83d, sp = 0x20040000, trailing = 0, protectedTlv = false } = {}) {
  const head = new Uint8Array(hdrSize);
  head.set([...le32(magic), ...le32(0), ...le16(hdrSize), ...le16(protectedTlv ? 8 : 0), ...le32(imgSize), ...le32(flags),
    version[0], version[1], ...le16(version[2]), ...le32(version[3])], 0);
  const body = new Uint8Array(imgSize);
  body.set(le32(sp), 0);
  for (let i = 8; i < imgSize; i++) body[i] = (i * 31) & 0xff;
  const tlvs = [];
  if (hash) tlvs.push(0x10, 0, ...le16(32), ...new Array(32).fill(0xab));
  if (sig) tlvs.push(0x20, 0, ...le16(256), ...new Array(256).fill(0x5a));
  const info = [...le16(0x6907), ...le16(4 + tlvs.length)];
  const prot = protectedTlv ? [...le16(0x6908), ...le16(8), 0x50, 0, ...le16(0)] : [];
  const tail = Uint8Array.from([...prot, ...info, ...tlvs, ...new Array(trailing).fill(0)]);
  const out = new Uint8Array(head.length + body.length + tail.length);
  out.set(head, 0); out.set(body, head.length); out.set(tail, head.length + body.length);
  return out;
}
module.exports = { makeImage };
