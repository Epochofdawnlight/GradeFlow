'use strict';
/**
 * 最小 ZIP 读写引擎（1.2.3）：零第三方依赖，仅用 Node 内置 zlib。
 * 只实现本项目需要的子集：普通文件 + 目录条目、deflate(store 兜底)、UTF-8 文件名、CRC32。
 * 不做加密/分卷/大文件 ZIP64——项目单任务上限 2GB、单包文件数可控，用不到。
 *
 * 格式参考 PKWARE APPNOTE：local file header → data → central directory → EOCD。
 */
const zlib = require('zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const UTF8_FLAG = 0x0800;
const VERSION = 20; // 2.0：deflate / UTF-8 均在此版本支持
// 解压炸弹防护：单条目、累计体积与条目数上限（与任务 2GB 约定一致）
const MAX_ENTRY_RAW = 64 * 1024 * 1024;
const MAX_TOTAL_RAW = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES = 20000;

/** CRC32（IEEE 802.3），表驱动。 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** 归一化包内路径：正斜杠、去前导 /、禁止 .. 越界。 */
function normalizeEntryName(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw).replace(/\\/g, '/');
  while (s.charAt(0) === '/') s = s.slice(1);
  const parts = s.split('/').filter((x) => x && x !== '.');
  if (!parts.length || parts.indexOf('..') >= 0) {
    throw new Error('非法的包内路径：' + String(raw));
  }
  return parts.join('/');
}

/**
 * 打包。
 * @param {Array} entries [{name:'a/b.txt', data:Buffer|Uint8Array}, ...]
 * @returns {Buffer} zip 字节
 */
function buildZip(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const locals = [];
  const centrals = [];
  let offset = 0;

  list.forEach((entry) => {
    const name = normalizeEntryName(entry && entry.name);
    const nameBuf = Buffer.from(name, 'utf8');
    let raw = entry && entry.data;
    if (raw === undefined || raw === null) raw = Buffer.alloc(0);
    if (!(raw instanceof Buffer)) raw = Buffer.from(raw); // Uint8Array → Buffer
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(SIG_LOCAL, 0);
    lh.writeUInt16LE(VERSION, 4);
    lh.writeUInt16LE(UTF8_FLAG, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10); // mod time
    lh.writeUInt16LE(0, 12); // mod date
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(SIG_CENTRAL, 0);
    ch.writeUInt16LE(VERSION, 4);
    ch.writeUInt16LE(VERSION, 6);
    ch.writeUInt16LE(UTF8_FLAG, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); // extra
    ch.writeUInt16LE(0, 32); // comment
    ch.writeUInt16LE(0, 34); // disk
    ch.writeUInt16LE(0, 36); // internal attrs
    ch.writeUInt32LE(0, 38); // external attrs
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + payload.length;
  });

  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

/**
 * 解包：返回 Map<name, Buffer>，目录条目以 data=null 表示（这里统一跳过目录）。
 * 校验签名、CRC、路径安全；只读 central directory 列出的条目。
 */
function parseZip(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (data.length < 22) throw new Error('ZIP 文件过小');
  // 从尾部找 EOCD（允许尾部有注释）
  let eocdPos = -1;
  for (let i = data.length - 22; i >= 0 && i >= data.length - 22 - 65535; i--) {
    if (data.readUInt32LE(i) === SIG_EOCD) { eocdPos = i; break; }
  }
  if (eocdPos < 0) throw new Error('未找到 ZIP 结束记录');
  const count = data.readUInt16LE(eocdPos + 10);
  if (count > MAX_ENTRIES) throw new Error('ZIP 条目数超过上限（' + count + '），已拒绝解压');
  const centralOffset = data.readUInt32LE(eocdPos + 16);
  const out = new Map();
  let totalRaw = 0;
  let p = centralOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > data.length || data.readUInt32LE(p) !== SIG_CENTRAL) {
      throw new Error('ZIP 中央目录损坏（条目 ' + (i + 1) + '）');
    }
    const method = data.readUInt16LE(p + 10);
    const crc = data.readUInt32LE(p + 16);
    const compSize = data.readUInt32LE(p + 20);
    const rawSize = data.readUInt32LE(p + 24);
    const nameLen = data.readUInt16LE(p + 28);
    const extraLen = data.readUInt16LE(p + 30);
    const commentLen = data.readUInt16LE(p + 32);
    const localOffset = data.readUInt32LE(p + 42);
    const name = data.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (name.charAt(name.length - 1) === '/') continue; // 目录条目
    const safeName = normalizeEntryName(name);
    if (data.readUInt32LE(localOffset) !== SIG_LOCAL) throw new Error('ZIP 局部头损坏：' + safeName);
    const lNameLen = data.readUInt16LE(localOffset + 26);
    const lExtraLen = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = data.slice(dataStart, dataStart + compSize);
    let raw;
    if (method === 0) raw = comp;
    else if (method === 8) {
      if (rawSize > MAX_ENTRY_RAW) throw new Error('ZIP 单条目解压后过大（' + safeName + '），已拒绝');
      try {
        raw = zlib.inflateRawSync(comp, { maxOutputLength: MAX_ENTRY_RAW });
      } catch (e) {
        if (e && /maxOutputLength|larger than/i.test(String(e.message))) {
          throw new Error('ZIP 单条目解压超限（' + safeName + '），疑似压缩炸弹，已拒绝');
        }
        throw e;
      }
    }
    else throw new Error('不支持的 ZIP 压缩方式：' + method);
    totalRaw += raw.length;
    if (totalRaw > MAX_TOTAL_RAW) throw new Error('ZIP 累计解压体积超过 2GB 上限，疑似压缩炸弹，已拒绝');
    if (raw.length !== rawSize || crc32(raw) !== crc) throw new Error('ZIP 校验失败（CRC）：' + safeName);
    out.set(safeName, raw);
  }
  return out;
}

module.exports = { buildZip, parseZip, crc32, normalizeEntryName };
