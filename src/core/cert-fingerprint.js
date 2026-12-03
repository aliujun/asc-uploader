'use strict';

const forge = require('node-forge');
const crypto = require('crypto');

/** 签名算法 OID → 展示名称（覆盖 Android/iOS 常见算法，未知 OID 原样返回） */
const SIGNATURE_ALGORITHMS = {
  '1.2.840.113549.1.1.4': 'MD5withRSA',
  '1.2.840.113549.1.1.5': 'SHA1withRSA',
  '1.2.840.113549.1.1.10': 'RSASSA-PSS',
  '1.2.840.113549.1.1.11': 'SHA256withRSA',
  '1.2.840.113549.1.1.12': 'SHA384withRSA',
  '1.2.840.113549.1.1.13': 'SHA512withRSA',
  '1.2.840.10045.4.1': 'SHA1withECDSA',
  '1.2.840.10045.4.3.2': 'SHA256withECDSA',
  '1.2.840.10045.4.3.3': 'SHA384withECDSA',
  '1.2.840.10045.4.3.4': 'SHA512withECDSA',
};

/**
 * 计算证书 DER 的三种指纹（MD5 / SHA-1 / SHA-256）
 * @param {Buffer} derBuffer 证书 DER 字节
 * @returns {{md5: {plain: string, spaced: string}, sha1: {plain: string, spaced: string},
 *   sha256: {plain: string, spaced: string}}} plain 为大写连续 hex，spaced 为两位一组空格分隔
 */
function derFingerprints(derBuffer) {
  const compute = (algorithm) => {
    const hex = crypto.createHash(algorithm).update(derBuffer).digest('hex').toUpperCase();
    return {
      plain: hex,
      spaced: hex.replace(/(..)(?=.)/g, '$1 '),
    };
  };
  return {
    md5: compute('md5'),
    sha1: compute('sha1'),
    sha256: compute('sha256'),
  };
}

/**
 * 将 forge 证书对象转为 DER 字节（优先使用调用方提供的原始 DER，
 * 重编码可能与原始字节存在非规范编码差异，从而影响指纹计算）
 * @param {forge.pki.Certificate} cert forge 证书对象
 * @param {Buffer} [derBuffer] 原始 DER 字节（可选）
 * @returns {Buffer} 证书 DER 字节
 */
function certToDer(cert, derBuffer) {
  if (Buffer.isBuffer(derBuffer) && derBuffer.length > 0) {
    return derBuffer;
  }
  const asn1 = forge.pki.certificateToAsn1(cert);
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

/**
 * 序列化证书 subject / issuer 为 keytool 风格文本（CN=xx, OU=xx, ...）
 * @param {Object} distinguishedName forge 证书的 subject 或 issuer 对象
 * @returns {string} 序列化文本
 */
function dnToString(distinguishedName) {
  if (!distinguishedName || !Array.isArray(distinguishedName.attributes)) {
    return '';
  }
  return distinguishedName.attributes
    .map((attr) => `${attr.shortName || attr.name || attr.type}=${attr.value}`)
    .join(', ');
}

/**
 * 从证书 subject 的 OU 字段提取 Apple TeamId（10 位大写字母数字）
 * @param {forge.pki.Certificate} cert forge 证书对象
 * @returns {string|null} TeamId，非 Apple 证书（OU 不匹配）时返回 null
 */
function extractTeamId(cert) {
  const ou = cert.subject.getField('OU');
  if (!ou || typeof ou.value !== 'string' || !/^[A-Z0-9]{10}$/.test(ou.value)) {
    return null;
  }
  return ou.value;
}

/**
 * 提取公钥信息（RSA：指数/模数 hex/十进制；非 RSA 只给类型）
 * @param {forge.pki.Certificate} cert forge 证书对象
 * @returns {{type: string, exponent: string|null, keySizeBits: number|null,
 *   modulusHex: string|null, modulusDecimal: string|null}} 公钥信息
 */
function describePublicKey(cert) {
  const publicKey = cert.publicKey;
  if (!publicKey || !publicKey.n || !publicKey.e) {
    return { type: '非 RSA（EC 等）', exponent: null, keySizeBits: null, modulusHex: null, modulusDecimal: null };
  }
  let modulusHex = publicKey.n.toString(16).toUpperCase();
  if (modulusHex.length % 2 !== 0) {
    modulusHex = `0${modulusHex}`;
  }
  return {
    type: 'RSA',
    exponent: publicKey.e.toString(10),
    keySizeBits: publicKey.n.bitLength(),
    modulusHex,
    modulusDecimal: publicKey.n.toString(10),
  };
}

/**
 * 归一化 forge 证书的序列号为 hex 字符串（不足位补零、小写）
 * @param {forge.pki.Certificate} cert forge 证书对象
 * @returns {string} hex 序列号，空时返回空串
 */
function serialNumberHex(cert) {
  if (!cert.serialNumber || typeof cert.serialNumber !== 'string') {
    return '';
  }
  return cert.serialNumber.replace(/^0+/, '').toLowerCase() || '0';
}

/**
 * 提取证书的备案字段全集（指纹 / 公钥 / 主题 / 有效期 / 签名算法）
 * @param {forge.pki.Certificate} cert forge 证书对象
 * @param {Buffer} [derBuffer] 原始 DER 字节（可选，提供时指纹按原始字节计算）
 * @returns {Object} 备案字段（certificates 数组的单项结构）
 */
function describeCert(cert, derBuffer) {
  const der = certToDer(cert, derBuffer);
  const serialHex = serialNumberHex(cert);
  return {
    subject: dnToString(cert.subject),
    issuer: dnToString(cert.issuer),
    teamId: extractTeamId(cert),
    serialNumber: serialHex ? `0x${serialHex}` : '',
    validNotBefore: cert.validity.notBefore instanceof Date
      ? cert.validity.notBefore.toISOString() : String(cert.validity.notBefore || ''),
    validNotAfter: cert.validity.notAfter instanceof Date
      ? cert.validity.notAfter.toISOString() : String(cert.validity.notAfter || ''),
    signatureAlgorithm: SIGNATURE_ALGORITHMS[cert.signatureOid] || cert.signatureOid || '',
    publicKey: describePublicKey(cert),
    fingerprints: derFingerprints(der),
  };
}

/**
 * 从 DER 字节解析 forge 证书对象
 * @param {Buffer} derBuffer 证书 DER 字节
 * @returns {forge.pki.Certificate} forge 证书对象
 * @throws {Error} 解析失败时抛出
 */
function certFromDer(derBuffer) {
  try {
    const asn1 = forge.asn1.fromDer(derBuffer.toString('binary'));
    return forge.pki.certificateFromAsn1(asn1);
  } catch {
    throw new Error('证书 DER 解析失败：内容不是有效的 X.509 证书');
  }
}

/**
 * 一步到位：DER 字节 → 备案字段（保留原始 DER 计算指纹）
 * @param {Buffer} derBuffer 证书 DER 字节
 * @returns {Object} 备案字段
 * @throws {Error} 解析失败时抛出
 */
function describeCertFromDer(derBuffer) {
  return describeCert(certFromDer(derBuffer), derBuffer);
}

module.exports = {
  derFingerprints,
  describeCert,
  describeCertFromDer,
  certFromDer,
  certToDer,
};
