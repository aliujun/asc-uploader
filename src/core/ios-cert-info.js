'use strict';

const forge = require('node-forge');
const bplist = require('bplist-parser');
const { openZip, readEntry, closeZip } = require('./ipa-info');
const { extractPlistBuffer, extractProfileInfo } = require('./provision');

/**
 * 解析 .p12 文件（私钥+证书加密容器），提取全部证书
 * @param {Buffer} buffer p12 文件字节
 * @param {string} [password] p12 密码（空容器密码可留空）
 * @returns {{certs: Array<Buffer>, hasPrivateKey: boolean}} 证书 DER 列表与是否含私钥
 * @throws {Error} 密码错误或解析失败时抛出
 */
function parseP12(buffer, password = '') {
  let p12;
  try {
    const asn1 = forge.asn1.fromDer(buffer.toString('binary'));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
  } catch {
    throw new Error('p12 解析失败：密码错误或文件不是有效的 .p12');
  }
  const certs = [];
  let hasPrivateKey = false;
  for (const safeContents of p12.safeContents) {
    for (const bag of safeContents.safeBags) {
      if (bag.cert && bag.type === forge.pki.oids.certBag) {
        certs.push(Buffer.from(
          forge.asn1.toDer(forge.pki.certificateToAsn1(bag.cert)).getBytes(), 'binary'
        ));
      }
      if (bag.key
        && (bag.type === forge.pki.oids.keyBag || bag.type === forge.pki.oids.pkcs8ShroudedKeyBag)) {
        hasPrivateKey = true;
      }
    }
  }
  if (certs.length === 0) {
    throw new Error('该 .p12 中未找到任何证书');
  }
  return { certs, hasPrivateKey };
}

/**
 * 解析 .cer 证书文件（自适应 PEM 文本与 DER 二进制，PEM 可含多个证书块）
 * @param {Buffer} buffer cer 文件字节
 * @returns {{certs: Array<Buffer>, hasPrivateKey: boolean}} 证书 DER 列表
 * @throws {Error} 解析失败时抛出
 */
function parseCer(buffer) {
  const text = buffer.toString('utf8');
  if (text.includes('-----BEGIN CERTIFICATE-----')) {
    const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
    if (blocks.length === 0) {
      throw new Error('PEM 中未找到证书块');
    }
    const certs = blocks.map((block) => Buffer.from(forge.pki.pemToDer(block).getBytes(), 'binary'));
    return { certs, hasPrivateKey: false };
  }
  // DER：直接校验可解析后返回原始字节（保留原始 DER 保证指纹准确）
  const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(buffer.toString('binary')));
  if (!cert || !cert.subject) {
    throw new Error('证书 DER 解析失败：内容不是有效的 X.509 证书');
  }
  return { certs: [buffer], hasPrivateKey: false };
}

/**
 * 从 IPA 中提取备案信息：BundleId、应用名称、TeamId、描述文件内的开发者证书。
 * yauzl lazyEntries 模式下同一 zip 实例只能完整遍历一次，故单次遍历同时收集
 * Info.plist 与 embedded.mobileprovision 两个条目
 * @param {string} ipaPath IPA 文件绝对路径
 * @returns {Promise<{bundleId: string|null, appName: string|null, teamId: string|null,
 *   profileName: string|null, certs: Array<Buffer>}>}
 * @throws {Error} 描述文件缺失或其中无开发者证书时抛出
 */
async function parseIpaForBeian(ipaPath) {
  const zipfile = await openZip(ipaPath);
  let appInfo = { bundleId: null, appName: null };
  let profileInfo = null;
  let devCerts = [];
  try {
    const { infoEntry, profileEntry } = await findIpaEntries(zipfile);
    if (infoEntry) {
      appInfo = extractAppInfo(await readEntry(zipfile, infoEntry));
    }
    if (profileEntry) {
      const cmsBuffer = await readEntry(zipfile, profileEntry);
      const plistBuffer = extractPlistBuffer(cmsBuffer);
      profileInfo = extractProfileInfo(plistBuffer);
      devCerts = extractDeveloperCertificates(plistBuffer);
    }
  } finally {
    closeZip(zipfile);
  }
  if (!profileInfo) {
    throw new Error('IPA 中未找到 embedded.mobileprovision 描述文件（请确认是已签名的正式包）');
  }
  if (devCerts.length === 0) {
    throw new Error('描述文件中未找到开发者证书（DeveloperCertificates 为空）');
  }
  return {
    bundleId: appInfo.bundleId || profileInfo.bundleId || null,
    appName: appInfo.appName,
    teamId: profileInfo.teamId || null,
    profileName: profileInfo.name || null,
    certs: devCerts,
  };
}

/**
 * 单次遍历 zip，同时定位 Info.plist 与 embedded.mobileprovision 条目
 * @param {import('yauzl').ZipFile} zipfile yauzl zip 对象
 * @returns {Promise<{infoEntry: import('yauzl').Entry|null,
 *   profileEntry: import('yauzl').Entry|null}>} 两个目标条目
 * @throws {Error} 遍历出错时抛出
 */
function findIpaEntries(zipfile) {
  return new Promise((resolve, reject) => {
    let infoEntry = null;
    let profileEntry = null;
    zipfile.on('entry', (entry) => {
      if (!entry.fileName.endsWith('/')) {
        if (!infoEntry && /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry.fileName)) {
          infoEntry = entry;
        }
        if (!profileEntry
          && /^Payload\/[^/]+\.app\/embedded\.mobileprovision$/.test(entry.fileName)) {
          profileEntry = entry;
        }
      }
      zipfile.readEntry();
    });
    zipfile.on('end', () => resolve({ infoEntry, profileEntry }));
    zipfile.on('error', (err) => reject(err));
    zipfile.readEntry();
  });
}

/**
 * 从 Info.plist 提取 bundleId 与应用名称（兼容 binary/xml 两种 plist）
 * @param {Buffer} buffer Info.plist 内容
 * @returns {{bundleId: string|null, appName: string|null}} 应用基础信息
 */
function extractAppInfo(buffer) {
  const isBinary = buffer.length > 6 && buffer.subarray(0, 6).toString('ascii') === 'bplist';
  if (!isBinary) {
    return extractAppInfoFromXml(buffer.toString('utf8'));
  }
  try {
    const [parsed] = bplist.parseBuffer(buffer);
    return {
      bundleId: parsed.CFBundleIdentifier || null,
      appName: parsed.CFBundleDisplayName || parsed.CFBundleName || null,
    };
  } catch {
    return { bundleId: null, appName: null };
  }
}

/**
 * 从 XML plist 提取 bundleId 与应用名称
 * @param {string} xml plist 文本
 * @returns {{bundleId: string|null, appName: string|null}} 应用基础信息
 */
function extractAppInfoFromXml(xml) {
  const pick = (key) => {
    const matched = xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
    return matched ? matched[1] : null;
  };
  return {
    bundleId: pick('CFBundleIdentifier'),
    appName: pick('CFBundleDisplayName') || pick('CFBundleName'),
  };
}

/**
 * 从描述文件 plist 中提取开发者证书列表（兼容 binary/xml 两种 plist）
 * @param {Buffer} plistBuffer 描述文件 plist 字节
 * @returns {Array<Buffer>} 证书 DER 列表（第一项为签名用主证书）
 */
function extractDeveloperCertificates(plistBuffer) {
  const isBinary = plistBuffer.length > 6 && plistBuffer.subarray(0, 6).toString('ascii') === 'bplist';
  if (!isBinary) {
    return extractDeveloperCertificatesFromXml(plistBuffer.toString('utf8'));
  }
  try {
    const [parsed] = bplist.parseBuffer(plistBuffer);
    if (!Array.isArray(parsed.DeveloperCertificates)) {
      return [];
    }
    return parsed.DeveloperCertificates
      .filter((cert) => Buffer.isBuffer(cert) && cert.length > 0)
      .map((cert) => Buffer.from(cert));
  } catch {
    return [];
  }
}

/**
 * 从 XML plist 文本中提取 DeveloperCertificates 的 base64 证书数组
 * @param {string} xml plist 文本
 * @returns {Array<Buffer>} 证书 DER 列表
 */
function extractDeveloperCertificatesFromXml(xml) {
  const arrayMatch = xml.match(/<key>DeveloperCertificates<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!arrayMatch) {
    return [];
  }
  const dataBlocks = arrayMatch[1].match(/<data>([\s\S]*?)<\/data>/g) || [];
  return dataBlocks
    .map((block) => block.replace(/<\/?data>/g, '').replace(/\s+/g, ''))
    .map((base64) => Buffer.from(base64, 'base64'))
    .filter((cert) => cert.length > 0);
}

module.exports = { parseP12, parseCer, parseIpaForBeian };
