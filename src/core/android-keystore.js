'use strict';

const forge = require('node-forge');

/** JKS 魔数（Java KeyStore 二进制格式标识） */
const JKS_MAGIC = 0xFEEDFEED;

/** 私钥条目标识（JKS entry tag） */
const JKS_TAG_PRIVATE_KEY = 1;
/** 受信证书条目标识（JKS entry tag） */
const JKS_TAG_TRUSTED_CERT = 2;

/**
 * 二进制读取器：游标式顺序读取 JKS 字段
 */
class BinaryReader {
  /**
   * @param {Buffer} buffer 输入字节
   */
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  /**
   * 剩余可读字节数
   * @returns {number} 剩余字节数
   */
  remaining() {
    return this.buffer.length - this.offset;
  }

  /**
   * 读取 4 字节大端无符号整数
   * @returns {number} 整数值
   * @throws {Error} 越界时抛出
   */
  readUInt32() {
    this.assertRemaining(4);
    const value = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  /**
   * 读取 2 字节大端无符号整数
   * @returns {number} 整数值
   * @throws {Error} 越界时抛出
   */
  readUInt16() {
    this.assertRemaining(2);
    const value = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  /**
   * 读取指定长度字节并推进游标
   * @param {number} length 字节数
   * @returns {Buffer} 字节内容
   * @throws {Error} 越界时抛出
   */
  readBytes(length) {
    if (length < 0) {
      throw new Error('JKS 结构损坏：负长度字段');
    }
    this.assertRemaining(length);
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  /**
   * 读取 JKS 变长字符串（u16 长度前缀，modified UTF-8，按 UTF-8 解码即可覆盖常规别名）
   * @returns {string} 字符串
   * @throws {Error} 越界时抛出
   */
  readString() {
    const length = this.readUInt16();
    return this.readBytes(length).toString('utf8');
  }

  /**
   * 校验剩余可读长度
   * @param {number} need 需要的字节数
   * @returns {void}
   * @throws {Error} 不足时抛出
   */
  assertRemaining(need) {
    if (this.remaining() < need) {
      throw new Error('JKS 结构损坏：数据长度不足');
    }
  }
}

/**
 * 从私钥条目读取证书链（私钥加密块本身跳过不解密——提取证书无需密码）
 * @param {BinaryReader} reader 读取器（已定位到条目日期之后）
 * @returns {Array<Buffer>} 证书 DER 字节列表
 * @throws {Error} 结构异常时抛出
 */
function readPrivateKeyEntryCerts(reader) {
  const keyLength = reader.readUInt32();
  reader.readBytes(keyLength);
  const chainCount = reader.readUInt32();
  if (chainCount < 0 || chainCount > 64) {
    throw new Error('JKS 结构损坏：证书链条目数异常');
  }
  const certs = [];
  for (let i = 0; i < chainCount; i += 1) {
    reader.readString();
    const certLength = reader.readUInt32();
    certs.push(Buffer.from(reader.readBytes(certLength)));
  }
  return certs;
}

/**
 * 从受信证书条目读取证书
 * @param {BinaryReader} reader 读取器（已定位到条目日期之后）
 * @returns {Array<Buffer>} 证书 DER 字节列表（单项）
 * @throws {Error} 结构异常时抛出
 */
function readTrustedCertEntry(reader) {
  reader.readString();
  const certLength = reader.readUInt32();
  return [Buffer.from(reader.readBytes(certLength))];
}

/**
 * 解析 JKS 格式 keystore：提取全部别名及其证书（证书在 JKS 中明文存储，
 * 私钥加密块跳过不解密，因此读取证书无需密码；末尾的完整性校验和同样跳过）
 * @param {Buffer} buffer keystore 文件字节
 * @returns {{format: 'JKS', aliases: Array<{alias: string, hasPrivateKey: boolean, certs: Array<Buffer>}>}}
 * @throws {Error} 魔数/结构不合法时抛出
 */
function parseJks(buffer) {
  const reader = new BinaryReader(buffer);
  const magic = reader.readUInt32();
  if (magic !== JKS_MAGIC) {
    throw new Error('不是有效的 JKS keystore（魔数不匹配）');
  }
  const version = reader.readUInt32();
  if (version !== 1 && version !== 2) {
    throw new Error(`不支持的 JKS 版本: ${version}`);
  }
  const count = reader.readUInt32();
  if (count > 1024) {
    throw new Error('JKS 结构损坏：条目数异常');
  }
  const aliases = [];
  for (let i = 0; i < count; i += 1) {
    const tag = reader.readUInt32();
    const alias = reader.readString();
    reader.readBytes(8); // 创建时间（int64，跳过）
    if (tag === JKS_TAG_PRIVATE_KEY) {
      aliases.push({ alias, hasPrivateKey: true, certs: readPrivateKeyEntryCerts(reader) });
    } else if (tag === JKS_TAG_TRUSTED_CERT) {
      aliases.push({ alias, hasPrivateKey: false, certs: readTrustedCertEntry(reader) });
    } else {
      throw new Error(`JKS 结构损坏：未知条目类型 ${tag}`);
    }
  }
  return { format: 'JKS', aliases };
}

/**
 * 从 PKCS12 证书袋属性中提取 friendlyName 别名
 * @param {Object} bag forge pkcs12 的 safeBag 对象
 * @returns {string|null} 别名，无属性时返回 null
 */
function bagFriendlyName(bag) {
  if (!Array.isArray(bag.attributes)) {
    return null;
  }
  for (const attr of bag.attributes) {
    if (attr.type !== forge.pki.oids.friendlyName) {
      continue;
    }
    const value = attr.value && attr.value.value;
    if (typeof value !== 'string') {
      continue;
    }
    try {
      return Buffer.from(value, 'binary').swap16().toString('utf16le');
    } catch {
      return value;
    }
  }
  return null;
}

/**
 * 解析 PKCS12 格式 keystore（新版 keytool 默认格式，需要密码解密）
 * @param {Buffer} buffer keystore 文件字节
 * @param {string} [password] keystore 密码（缺省尝试空密码）
 * @returns {{format: 'PKCS12', aliases: Array<{alias: string, hasPrivateKey: boolean, certs: Array<Buffer>}>}}
 * @throws {Error} 密码错误或结构不合法时抛出
 */
function parsePkcs12(buffer, password = '') {
  let p12;
  try {
    const asn1 = forge.asn1.fromDer(buffer.toString('binary'));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
  } catch {
    throw new Error('PKCS12 解析失败：密码错误或文件不是有效的 PKCS12 keystore');
  }
  const aliases = [];
  for (const safeContents of p12.safeContents) {
    for (const bag of safeContents.safeBags) {
      if (bag.cert && bag.type === forge.pki.oids.certBag) {
        const der = Buffer.from(
          forge.asn1.toDer(forge.pki.certificateToAsn1(bag.cert)).getBytes(), 'binary'
        );
        aliases.push({
          alias: bagFriendlyName(bag) || '',
          hasPrivateKey: false,
          certs: [der],
        });
      }
    }
  }
  if (aliases.length === 0) {
    throw new Error('该 PKCS12 中未找到任何证书');
  }
  return { format: 'PKCS12', aliases };
}

/**
 * 解析 keystore 文件（自动识别 JKS / PKCS12）：
 * JKS 证书明文存储可直接提取；PKCS12 需要密码
 * @param {Buffer} buffer keystore 文件字节
 * @param {string} [password] keystore 密码（PKCS12 必需，JKS 提取证书可不填）
 * @returns {{format: 'JKS'|'PKCS12', aliases: Array<{alias: string, hasPrivateKey: boolean, certs: Array<Buffer>}>}}
 * @throws {Error} 无法识别或解析失败时抛出
 */
function parseKeystore(buffer, password = '') {
  if (buffer.length >= 4
    && buffer[0] === 0xFE && buffer[1] === 0xED && buffer[2] === 0xFE && buffer[3] === 0xED) {
    return parseJks(buffer);
  }
  return parsePkcs12(buffer, password);
}

module.exports = { parseKeystore, parseJks, parsePkcs12 };
