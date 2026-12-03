'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { getDir, ensureDirs } = require('../../config/paths');
const { describeCertFromDer } = require('../../core/cert-fingerprint');
const keystore = require('../../core/android-keystore');
const apkInfo = require('../../core/apk-info');
const iosCert = require('../../core/ios-cert-info');
const { openZip, closeZip } = require('../../core/ipa-info');

const router = express.Router();

/** 单文件大小上限（字节）：APK/IPA 可达数百 MB，1GB 兜底 */
const MAX_FILE_SIZE = 1024 * 1024 * 1024;

/**
 * 统一错误响应
 * @param {import('express').Response} res 响应对象
 * @param {number} status HTTP 状态码
 * @param {string} message 错误信息
 * @returns {void}
 */
function sendError(res, status, message) {
  res.status(status).json({ error: message });
}

/**
 * PUT /api/beian/extract?filename=xx
 * 原始二进制 body 流式落盘 beian-tmp/，完成后按文件魔数自动识别
 * （APK / IPA / keystore / p12 / cer）并提取 App 备案字段，随后删除临时文件。
 * 可选请求头 x-beian-password 提供 p12 / PKCS12 keystore 密码。
 * 该路由必须在全局 body parser 之前挂载。
 * @returns {void}
 */
router.put('/extract', async (req, res) => {
  const fileName = String(req.query.filename || '');
  if (!fileName.trim()) {
    sendError(res, 400, '缺少 filename 参数');
    return;
  }
  const declaredSize = Number(req.headers['content-length']);
  if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
    sendError(res, 411, '缺少 Content-Length 或值非法');
    return;
  }
  if (declaredSize > MAX_FILE_SIZE) {
    sendError(res, 413, '文件超过 1GB 上限');
    return;
  }

  const password = req.headers['x-beian-password'] ? String(req.headers['x-beian-password']) : '';
  const fileId = crypto.randomUUID();
  const targetPath = path.join(getDir('beianTmp'), `${fileId}.bin`);
  try {
    await ensureDirs();
  } catch (err) {
    sendError(res, 500, `临时目录创建失败：${err.message}`);
    return;
  }
  const writeStream = fs.createWriteStream(targetPath);
  let settled = false;
  let aborted = false;

  const fail = (status, message) => {
    aborted = true;
    settled = true;
    writeStream.destroy();
    sendError(res, status, message);
    req.destroy();
    fsp.unlink(targetPath).catch(() => {});
  };

  req.on('data', (chunk) => {
    if (aborted) {
      return;
    }
    if (!writeStream.write(chunk)) {
      req.pause();
      writeStream.once('drain', () => req.resume());
    }
  });

  req.on('error', () => {
    if (!aborted) {
      aborted = true;
      writeStream.destroy();
      fsp.unlink(targetPath).catch(() => {});
    }
  });

  req.on('end', async () => {
    if (aborted) {
      return;
    }
    try {
      await new Promise((resolve, reject) => {
        writeStream.end(resolve);
        writeStream.on('error', reject);
      });
      const result = await analyzeFile(targetPath, password);
      settled = true;
      res.json(result);
    } catch (err) {
      settled = true;
      sendError(res, 400, err.message || '备案信息提取失败');
    } finally {
      fsp.unlink(targetPath).catch(() => {});
    }
  });

  req.on('close', () => {
    if (aborted || settled) {
      return;
    }
    // Node 18+ 在请求体完整接收（end 已触发）后会立即触发 close，属正常流关闭；
    // 仅在请求体未读完（readableEnded=false）时视为客户端中途断开，清理半成品文件
    if (req.readableEnded) {
      return;
    }
    aborted = true;
    writeStream.destroy();
    fsp.unlink(targetPath).catch(() => {});
  });
});

/**
 * 识别文件类型并提取备案字段（按魔数分派）
 * @param {string} filePath 落盘文件绝对路径
 * @param {string} password 用户提供的密码（p12 / PKCS12 keystore 用）
 * @returns {Promise<Object>} 统一备案信息结构
 * @throws {Error} 无法识别或解析失败时抛出
 */
async function analyzeFile(filePath, password) {
  const header = Buffer.alloc(64);
  const fd = await fsp.open(filePath, 'r');
  try {
    await fd.read(header, 0, 64, 0);
  } finally {
    await fd.close();
  }
  const { size } = await fsp.stat(filePath);

  // ZIP（APK / IPA）
  if (header[0] === 0x50 && header[1] === 0x4B) {
    const zipType = await detectZipType(filePath);
    if (zipType === 'apk') {
      return analyzeApk(filePath);
    }
    if (zipType === 'ipa') {
      return analyzeIpa(filePath);
    }
    throw new Error('ZIP 文件既不是 Android APK 也不是 iOS IPA');
  }

  // JKS keystore（证书明文，无需密码）
  if (header[0] === 0xFE && header[1] === 0xED && header[2] === 0xFE && header[3] === 0xED) {
    return analyzeKeystore(filePath, size, password);
  }

  // PEM 文本（cer）
  if (header.toString('utf8', 0, 32).includes('-----BEGIN')) {
    return analyzeCer(filePath, size);
  }

  // DER 结构：优先按 p12（需要密码），失败再按 X.509 证书
  if (header[0] === 0x30) {
    try {
      return analyzeP12(filePath, size, password);
    } catch (p12Error) {
      try {
        return analyzeCer(filePath, size);
      } catch {
        throw p12Error;
      }
    }
  }
  throw new Error('无法识别文件类型（支持 APK / IPA / keystore / p12 / cer）');
}

/**
 * 判断 zip 文件是 APK 还是 IPA（按特征条目名）
 * @param {string} filePath 文件路径
 * @returns {Promise<'apk'|'ipa'|null>} 类型，两者都不是返回 null
 */
async function detectZipType(filePath) {
  const zipfile = await openZip(filePath);
  try {
    const entries = await apkInfo.collectEntries(zipfile);
    if (entries.some((e) => e.fileName === 'AndroidManifest.xml')) {
      return 'apk';
    }
    if (entries.some((e) => /^Payload\/[^/]+\.app\//.test(e.fileName))) {
      return 'ipa';
    }
    return null;
  } catch {
    return null;
  } finally {
    closeZip(zipfile);
  }
}

/**
 * APK 备案信息：包名 + 签名证书
 * @param {string} filePath APK 路径
 * @returns {Promise<Object>} 统一备案信息结构
 * @throws {Error} 提取失败时抛出
 */
async function analyzeApk(filePath) {
  const { packageName, certificates, schemes } = await apkInfo.parseApk(filePath);
  const certs = certificates.map((der) => describeCertFromDer(der));
  return {
    source: 'apk',
    platform: 'android',
    packageName,
    appName: null,
    teamId: null,
    format: null,
    alias: null,
    hasPrivateKey: false,
    signatureSchemes: schemes,
    multiAlias: false,
    certificates: certs,
  };
}

/**
 * IPA 备案信息：BundleId + 应用名 + TeamId + 开发者证书
 * @param {string} filePath IPA 路径
 * @returns {Promise<Object>} 统一备案信息结构
 * @throws {Error} 提取失败时抛出
 */
async function analyzeIpa(filePath) {
  const info = await iosCert.parseIpaForBeian(filePath);
  const certs = info.certs.map((der) => describeCertFromDer(der));
  const certTeamId = certs.length > 0 ? certs[0].teamId : null;
  return {
    source: 'ipa',
    platform: 'ios',
    packageName: info.bundleId,
    appName: info.appName,
    teamId: info.teamId || certTeamId,
    format: null,
    alias: info.profileName,
    hasPrivateKey: false,
    signatureSchemes: [],
    multiAlias: false,
    certificates: certs,
  };
}

/**
 * keystore（JKS/PKCS12）备案信息：证书（JKS 无需密码，PKCS12 需要）
 * @param {string} filePath keystore 路径
 * @param {number} size 文件大小（字节）
 * @param {string} password keystore 密码
 * @returns {Promise<Object>} 统一备案信息结构
 * @throws {Error} 解析失败时抛出
 */
async function analyzeKeystore(filePath, size, password) {
  const buffer = await readAll(filePath, size);
  const { format, aliases } = keystore.parseKeystore(buffer, password);
  if (aliases.length === 0) {
    throw new Error('keystore 中未找到任何证书条目');
  }
  // 签名证书优先取含私钥的别名（Android 签名用），否则取第一个
  const primary = aliases.find((a) => a.hasPrivateKey && a.certs.length > 0) || aliases[0];
  const certs = primary.certs.map((der) => describeCertFromDer(der));
  if (certs.length === 0) {
    throw new Error(`别名「${primary.alias}」下没有证书`);
  }
  return {
    source: 'keystore',
    platform: 'android',
    packageName: null,
    appName: null,
    teamId: null,
    format,
    alias: primary.alias,
    hasPrivateKey: primary.hasPrivateKey,
    signatureSchemes: [],
    multiAlias: aliases.length > 1,
    extraAliases: aliases.length > 1 ? aliases.map((a) => a.alias) : [],
    certificates: certs,
  };
}

/**
 * p12 备案信息：证书（需要密码）
 * @param {string} filePath p12 路径
 * @param {number} size 文件大小（字节）
 * @param {string} password p12 密码
 * @returns {Promise<Object>} 统一备案信息结构
 * @throws {Error} 解析失败时抛出
 */
async function analyzeP12(filePath, size, password) {
  const buffer = await readAll(filePath, size);
  const { certs, hasPrivateKey } = iosCert.parseP12(buffer, password);
  const descriptions = certs.map((der) => describeCertFromDer(der));
  return {
    source: 'p12',
    platform: 'ios',
    packageName: null,
    appName: null,
    teamId: descriptions.length > 0 ? descriptions[0].teamId : null,
    format: 'PKCS12',
    alias: null,
    hasPrivateKey,
    signatureSchemes: [],
    multiAlias: false,
    certificates: descriptions,
  };
}

/**
 * cer 备案信息：证书（PEM/DER 自适应）
 * @param {string} filePath cer 路径
 * @param {number} size 文件大小（字节）
 * @returns {Promise<Object>} 统一备案信息结构
 * @throws {Error} 解析失败时抛出
 */
async function analyzeCer(filePath, size) {
  const buffer = await readAll(filePath, size);
  const { certs, hasPrivateKey } = iosCert.parseCer(buffer);
  const descriptions = certs.map((der) => describeCertFromDer(der));
  return {
    source: 'cer',
    platform: 'ios',
    packageName: null,
    appName: null,
    teamId: descriptions.length > 0 ? descriptions[0].teamId : null,
    format: null,
    alias: null,
    hasPrivateKey,
    signatureSchemes: [],
    multiAlias: false,
    certificates: descriptions,
  };
}

/**
 * 读取整个文件
 * @param {string} filePath 文件路径
 * @param {number} size 预期大小（字节）
 * @returns {Promise<Buffer>} 文件内容
 */
async function readAll(filePath, size) {
  const fd = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(size);
    await fd.read(buffer, 0, size, 0);
    return buffer;
  } finally {
    await fd.close();
  }
}

module.exports = { router };
