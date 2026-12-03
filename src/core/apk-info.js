'use strict';

const fs = require('fs').promises;
const forge = require('node-forge');
const { openZip, readEntry, closeZip } = require('./ipa-info');

/** ZIP EOCD 签名（小端） */
const EOCD_SIGNATURE = 0x06054b50;
/** APK Signing Block 尾部魔数 */
const APK_SIG_BLOCK_MAGIC = 'APK Sig Block 42';
/** v2 签名块 pair ID */
const SIG_BLOCK_V2_ID = 0x7109871a;
/** v3 签名块 pair ID */
const SIG_BLOCK_V3_ID = 0xf05368c0;
/** AXML 字符串池 UTF-8 标志位 */
const AXML_UTF8_FLAG = 0x100;
/** AXML chunk 类型：字符串池 */
const AXML_CHUNK_STRING_POOL = 0x0001;
/** AXML chunk 类型：开始元素 */
const AXML_CHUNK_START_ELEMENT = 0x0102;
/** AXML 无效索引标记（0xFFFFFFFF） */
const AXML_NO_INDEX = 0xFFFFFFFF;
/** AXML 字符串类型 dataType */
const AXML_TYPE_STRING = 0x03;

/**
 * 从 APK 中提取备案信息：包名（AndroidManifest.xml）+ 签名证书（v3/v2/v1）
 * @param {string} apkPath APK 文件绝对路径
 * @returns {Promise<{packageName: string|null, certificates: Array<Buffer>, schemes: Array<string>}>}
 * @throws {Error} 找不到任何签名证书时抛出
 */
async function parseApk(apkPath) {
  const zipData = await readApkZipEntries(apkPath);
  const packageName = zipData.manifestBuffer
    ? extractAxmlPackageName(zipData.manifestBuffer) : null;

  const certificates = [];
  const schemes = [];

  const blockCerts = await extractSigningBlockCertificates(apkPath);
  if (blockCerts.v3) {
    certificates.push(...blockCerts.v3);
    schemes.push('v3');
  } else if (blockCerts.v2) {
    certificates.push(...blockCerts.v2);
    schemes.push('v2');
  }
  if (certificates.length === 0 && zipData.v1Pkcs7Buffer) {
    certificates.push(...extractCertsFromPkcs7(zipData.v1Pkcs7Buffer));
    schemes.push('v1');
  }
  if (certificates.length === 0) {
    throw new Error('APK 中未找到任何签名证书（v1/v2/v3 均缺失）');
  }
  return { packageName, certificates, schemes };
}

/**
 * 打开 APK zip 并读取关键条目：AndroidManifest.xml 与首个 v1 签名块（META-INF/*.RSA）
 * @param {string} apkPath APK 文件绝对路径
 * @returns {Promise<{manifestBuffer: Buffer|null, v1Pkcs7Buffer: Buffer|null}>}
 * @throws {Error} 文件无法作为 zip 打开时抛出
 */
async function readApkZipEntries(apkPath) {
  const zipfile = await openZip(apkPath);
  let manifestBuffer = null;
  let v1Pkcs7Buffer = null;
  try {
    const entries = await collectEntries(zipfile);
    const manifestEntry = entries.find((e) => e.fileName === 'AndroidManifest.xml');
    if (manifestEntry) {
      manifestBuffer = await readEntry(zipfile, manifestEntry);
    }
    const v1Entry = entries.find(
      (e) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(e.fileName)
    );
    if (v1Entry) {
      v1Pkcs7Buffer = await readEntry(zipfile, v1Entry);
    }
  } finally {
    closeZip(zipfile);
  }
  return { manifestBuffer, v1Pkcs7Buffer };
}

/**
 * 遍历 zip 全部条目（lazyEntries 模式）
 * @param {import('yauzl').ZipFile} zipfile yauzl zip 对象
 * @returns {Promise<Array<import('yauzl').Entry>>} 条目列表
 * @throws {Error} 遍历出错时抛出
 */
function collectEntries(zipfile) {
  return new Promise((resolve, reject) => {
    const entries = [];
    zipfile.on('entry', (entry) => {
      entries.push(entry);
      zipfile.readEntry();
    });
    zipfile.on('end', () => resolve(entries));
    zipfile.on('error', (err) => reject(err));
    zipfile.readEntry();
  });
}

/**
 * 解析二进制 AndroidManifest.xml（AXML），提取 manifest 根元素的 package 属性
 * @param {Buffer} axmlBuffer AndroidManifest.xml 二进制内容
 * @returns {string|null} 包名，未找到时返回 null
 * @throws {Error} AXML 结构损坏时抛出
 */
function extractAxmlPackageName(axmlBuffer) {
  const strings = parseAxmlStringPool(axmlBuffer);
  const element = findAxmlStartElement(axmlBuffer, strings);
  if (!element) {
    return null;
  }
  for (const attr of element.attributes) {
    if (attr.name !== 'package') {
      continue;
    }
    if (attr.rawValue !== null) {
      return attr.rawValue;
    }
    if (attr.type === AXML_TYPE_STRING && strings[attr.dataIndex]) {
      return strings[attr.dataIndex];
    }
  }
  return null;
}

/**
 * 解析 AXML 字符串池（第一个 string pool chunk）
 * @param {Buffer} axmlBuffer AXML 内容
 * @returns {Array<string>} 字符串列表（按索引取值）
 * @throws {Error} 结构损坏时抛出
 */
function parseAxmlStringPool(axmlBuffer) {
  let offset = 8; // 跳过文件头（magic + fileSize）
  while (offset + 8 <= axmlBuffer.length) {
    const chunkType = axmlBuffer.readUInt16LE(offset);
    const chunkSize = axmlBuffer.readUInt32LE(offset + 4);
    if (chunkSize <= 0 || offset + chunkSize > axmlBuffer.length) {
      throw new Error('AXML 结构损坏：chunk 长度越界');
    }
    if (chunkType === AXML_CHUNK_STRING_POOL) {
      return readStringPoolChunk(axmlBuffer, offset);
    }
    offset += chunkSize;
  }
  return [];
}

/**
 * 读取字符串池 chunk 的全部字符串
 * @param {Buffer} axmlBuffer AXML 内容
 * @param {number} chunkStart 字符串池 chunk 起始偏移
 * @returns {Array<string>} 字符串列表
 */
function readStringPoolChunk(axmlBuffer, chunkStart) {
  const stringCount = axmlBuffer.readUInt32LE(chunkStart + 8);
  const flags = axmlBuffer.readUInt32LE(chunkStart + 16);
  const stringsStart = axmlBuffer.readUInt32LE(chunkStart + 20);
  const isUtf8 = (flags & AXML_UTF8_FLAG) !== 0;
  const strings = [];
  for (let i = 0; i < stringCount; i += 1) {
    const offsetField = chunkStart + 28 + i * 4;
    if (offsetField + 4 > axmlBuffer.length) {
      throw new Error('AXML 结构损坏：字符串偏移越界');
    }
    const strOffset = stringsStart + axmlBuffer.readUInt32LE(offsetField);
    const pos = chunkStart + strOffset;
    strings.push(readPoolString(axmlBuffer, pos, isUtf8));
  }
  return strings;
}

/**
 * 读取字符串池中的单个字符串（兼容 UTF-8 与 UTF-16 两种编码）
 * @param {Buffer} axmlBuffer AXML 内容
 * @param {number} pos 字符串数据起始偏移
 * @param {boolean} isUtf8 是否 UTF-8 编码
 * @returns {string} 字符串内容
 * @throws {Error} 越界时抛出
 */
function readPoolString(axmlBuffer, pos, isUtf8) {
  let length = axmlBuffer.readUInt16LE(pos);
  pos += 2;
  if (length & 0x8000) {
    length = ((length & 0x7FFF) << 16) | axmlBuffer.readUInt16LE(pos);
    pos += 2;
  }
  if (isUtf8) {
    let byteCount = axmlBuffer.readUInt8(pos);
    pos += 1;
    if (byteCount & 0x80) {
      byteCount = ((byteCount & 0x7F) << 8) | axmlBuffer.readUInt8(pos);
      pos += 1;
    }
    return axmlBuffer.toString('utf8', pos, pos + byteCount);
  }
  return axmlBuffer.toString('utf16le', pos, pos + length * 2);
}

/**
 * 扫描 AXML 找到第一个 start element（即根元素 manifest），解析其属性
 * @param {Buffer} axmlBuffer AXML 内容
 * @param {Array<string>} strings 字符串池
 * @returns {{tagName: string, attributes: Array<{name: string, rawValue: string|null,
 *   type: number, dataIndex: number}>}|null} 根元素信息，未找到返回 null
 */
function findAxmlStartElement(axmlBuffer, strings) {
  let offset = 8;
  while (offset + 8 <= axmlBuffer.length) {
    const chunkType = axmlBuffer.readUInt16LE(offset);
    const chunkSize = axmlBuffer.readUInt32LE(offset + 4);
    if (chunkSize <= 0 || offset + chunkSize > axmlBuffer.length) {
      throw new Error('AXML 结构损坏：chunk 长度越界');
    }
    if (chunkType === AXML_CHUNK_START_ELEMENT) {
      return parseStartElementChunk(axmlBuffer, offset, strings);
    }
    offset += chunkSize;
  }
  return null;
}

/**
 * 解析 start element chunk 的标签名与属性
 * @param {Buffer} axmlBuffer AXML 内容
 * @param {number} chunkStart chunk 起始偏移
 * @param {Array<string>} strings 字符串池
 * @returns {{tagName: string, attributes: Array<Object>}} 元素信息
 */
function parseStartElementChunk(axmlBuffer, chunkStart, strings) {
  const nameIndex = axmlBuffer.readUInt32LE(chunkStart + 20);
  const attrStart = axmlBuffer.readUInt16LE(chunkStart + 24);
  const attrCount = axmlBuffer.readUInt16LE(chunkStart + 28);
  const attributes = [];
  for (let i = 0; i < attrCount; i += 1) {
    const attrOffset = chunkStart + attrStart + i * 20;
    const nameIdx = axmlBuffer.readUInt32LE(attrOffset + 4);
    const rawValueIdx = axmlBuffer.readUInt32LE(attrOffset + 8);
    const dataType = axmlBuffer.readUInt8(attrOffset + 15);
    const dataIndex = axmlBuffer.readUInt32LE(attrOffset + 16);
    attributes.push({
      name: strings[nameIdx] || '',
      rawValue: rawValueIdx === AXML_NO_INDEX ? null : (strings[rawValueIdx] || null),
      type: dataType,
      dataIndex,
    });
  }
  return { tagName: strings[nameIndex] || '', attributes };
}

/**
 * 定位 ZIP 中央目录偏移（从文件尾部查找 EOCD 记录）
 * @param {string} filePath APK 文件路径
 * @returns {Promise<number>} 中央目录起始偏移
 * @throws {Error} EOCD 未找到时抛出
 */
async function findCentralDirectoryOffset(filePath) {
  const { size } = await fs.stat(filePath);
  const tailSize = Math.min(size, 65535 + 22);
  const tail = Buffer.alloc(tailSize);
  const fd = await fs.open(filePath, 'r');
  try {
    await fd.read(tail, 0, tailSize, size - tailSize);
  } finally {
    await fd.close();
  }
  for (let i = tailSize - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      const cdOffset = tail.readUInt32LE(i + 16);
      if (cdOffset + 32 <= size) {
        return cdOffset;
      }
      break;
    }
  }
  throw new Error('无法定位 ZIP 中央目录（文件可能不完整）');
}

/**
 * 读取并解析 APK Signing Block，提取 v3/v2 签名证书
 * @param {string} apkPath APK 文件绝对路径
 * @returns {Promise<{v3: Array<Buffer>|null, v2: Array<Buffer>|null}>} 两种方案的证书（无则 null）
 */
async function extractSigningBlockCertificates(apkPath) {
  let block;
  try {
    block = await readSigningBlock(apkPath);
  } catch {
    // 无签名块（仅 v1 签名的老 APK）按空处理，交由 v1 兜底
    return { v3: null, v2: null };
  }
  const v3Value = block.get(SIG_BLOCK_V3_ID);
  if (v3Value) {
    try {
      return { v3: extractSignerCertificates(v3Value), v2: null };
    } catch {
      // v3 解析失败时继续尝试 v2（不同工具生成的结构可能有差异）
    }
  }
  const v2Value = block.get(SIG_BLOCK_V2_ID);
  if (v2Value) {
    try {
      return { v3: null, v2: extractSignerCertificates(v2Value) };
    } catch {
      return { v3: null, v2: null };
    }
  }
  return { v3: null, v2: null };
}

/**
 * 读取 APK Signing Block 并按 pair ID 分组
 * @param {string} apkPath APK 文件绝对路径
 * @returns {Promise<Map<number, Buffer>>} pair ID → value 映射
 * @throws {Error} 无签名块或结构损坏时抛出
 */
async function readSigningBlock(apkPath) {
  const cdOffset = await findCentralDirectoryOffset(apkPath);
  const footerMagicStart = cdOffset - 16;
  if (footerMagicStart < 0) {
    throw new Error('APK 无签名块');
  }
  const header = Buffer.alloc(24);
  const fd = await fs.open(apkPath, 'r');
  try {
    await fd.read(header, 0, 24, cdOffset - 24);
  } finally {
    await fd.close();
  }
  const magic = header.toString('latin1', 8, 24);
  if (magic !== APK_SIG_BLOCK_MAGIC) {
    throw new Error('APK 无签名块（魔数不匹配）');
  }
  const blockSize = Number(header.readBigUInt64LE(0));
  if (blockSize <= 0 || blockSize > 128 * 1024 * 1024) {
    throw new Error('APK 签名块大小异常');
  }
  const blockStart = cdOffset - blockSize - 32;
  if (blockStart < 0) {
    throw new Error('APK 签名块偏移越界');
  }
  const block = Buffer.alloc(blockSize + 32);
  const fd2 = await fs.open(apkPath, 'r');
  try {
    await fd2.read(block, 0, block.length, blockStart);
  } finally {
    await fd2.close();
  }
  return parseSigningBlockPairs(block);
}

/**
 * 遍历签名块内的 length-prefixed pairs
 * @param {Buffer} block 签名块完整字节（含首尾 size 与 magic）
 * @returns {Map<number, Buffer>} pair ID → value 映射
 * @throws {Error} 结构损坏时抛出
 */
function parseSigningBlockPairs(block) {
  const blockSize = Number(block.readBigUInt64LE(0));
  const pairs = new Map();
  let offset = 8;
  const pairsEnd = 8 + blockSize;
  while (offset + 8 <= pairsEnd) {
    const pairLen = Number(block.readBigUInt64LE(offset));
    if (pairLen < 4 || offset + 8 + pairLen > pairsEnd) {
      throw new Error('APK 签名块结构损坏：pair 长度越界');
    }
    const id = block.readUInt32LE(offset + 8);
    pairs.set(id, Buffer.from(block.subarray(offset + 12, offset + 8 + pairLen)));
    offset += 8 + pairLen;
  }
  return pairs;
}

/**
 * 从 v2/v3 签名块的 signed data 中提取第一个签名者的证书链。
 * 两种方案的 signer 结构前两个字段一致（signedData 内：digests、certificates），
 * 因此统一解析
 * @param {Buffer} signedDataValue v2/v3 pair 的 value 字节
 * @returns {Array<Buffer>} 证书 DER 列表（第一项为签名者主证书）
 * @throws {Error} 结构损坏时抛出
 */
function extractSignerCertificates(signedDataValue) {
  const signers = [...iterateLengthPrefixed(signedDataValue)];
  if (signers.length === 0) {
    throw new Error('签名块中没有签名者');
  }
  const signerFields = [...iterateLengthPrefixed(signers[0])];
  if (signerFields.length < 2) {
    throw new Error('签名者结构损坏');
  }
  const signedDataFields = [...iterateLengthPrefixed(signerFields[0])];
  if (signedDataFields.length < 2) {
    throw new Error('signed data 结构损坏');
  }
  return [...iterateLengthPrefixed(signedDataFields[1])].map((cert) => Buffer.from(cert));
}

/**
 * u32 小端长度前缀序列遍历器
 * @param {Buffer} buffer 含 LP 序列的字节
 * @returns {Generator<Buffer>} 依次产出各 payload
 * @throws {Error} 长度越界时抛出
 */
function* iterateLengthPrefixed(buffer) {
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    offset += 4;
    if (offset + length > buffer.length) {
      throw new Error('长度前缀序列结构损坏');
    }
    yield buffer.subarray(offset, offset + length);
    offset += length;
  }
}

/**
 * 从 v1 签名块（META-INF/*.RSA，PKCS#7 SignedData）中提取证书
 * @param {Buffer} pkcs7Buffer PKCS#7 DER 字节
 * @returns {Array<Buffer>} 证书 DER 列表
 * @throws {Error} 解析失败时抛出
 */
function extractCertsFromPkcs7(pkcs7Buffer) {
  const asn1 = forge.asn1.fromDer(pkcs7Buffer.toString('binary'));
  // ContentInfo = SEQ { contentType OID(1.2.840.113549.1.7.2), [0] EXPLICIT SignedData }
  const contentInfo = asn1;
  if (!Array.isArray(contentInfo.value) || contentInfo.value.length < 2) {
    throw new Error('PKCS#7 结构损坏');
  }
  const signedData = contentInfo.value[1].value[0];
  const certSet = signedData.value.find(
    (node) => node.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && node.type === 0
  );
  if (!certSet || !Array.isArray(certSet.value)) {
    throw new Error('PKCS#7 中未找到证书集合');
  }
  const certificates = certSet.value
    .filter((node) => node.tagClass === forge.asn1.Class.UNIVERSAL
      && node.type === forge.asn1.Type.SEQUENCE)
    .map((node) => Buffer.from(forge.asn1.toDer(node).getBytes(), 'binary'));
  if (certificates.length === 0) {
    throw new Error('PKCS#7 证书集合为空');
  }
  return certificates;
}

module.exports = { parseApk, extractAxmlPackageName, extractCertsFromPkcs7, collectEntries };
