/* App 备案信息提取组件：上传 APK/IPA/keystore/p12/cer 自动提取备案所需字段 */
import { $, api, escapeHtml, fmtSize, toast, withLoading } from './common.js';

/** 组件标题（导航按钮文案唯一事实源） */
export const title = 'App 备案';

/** 支持的文件扩展名（file input 的 accept） */
const ACCEPT_EXTS = '.apk,.ipa,.keystore,.jks,.p12,.cer,.pem';

/** 来源类型 → 展示文案 */
const SOURCE_LABELS = {
  apk: 'Android APK',
  keystore: 'Android keystore',
  p12: 'iOS p12',
  cer: 'iOS cer',
  ipa: 'iOS IPA',
};

/** 证书来源展示顺序（签名算法 OID 不在此列，走单独字段） */
const KEY_USAGES = {
  android: 'App 签名证书（Android）',
  ios: 'App 签名证书（iOS）',
};

/** 组件状态：上传文件、提取结果、展示开关 */
const state = {
  file: null,
  result: null,
  certIndex: 0,
  spacedFingerprint: false,
};

/** 页面模板 */
export const template = `<section id="tab-beian" class="tab-panel">
            <div class="card">
                <h2>App 备案信息提取</h2>
                <p class="muted">上传签名相关文件，自动提取工信部 App 备案所需字段（包名、证书指纹 MD5 / SHA-1 / SHA-256、公钥、TeamId 等），
                    可一键复制完整备案信息摘要。备案提交需经云厂商系统人工操作，本工具仅负责材料提取。</p>
                <div class="form-row inline">
                    <label class="file-label"><span id="beian-file-name">选择文件（APK / IPA / keystore / p12 / cer）</span><input
                            type="file" id="beian-file" accept="${ACCEPT_EXTS}" hidden></label>
                    <input id="beian-password" type="password" placeholder="密码（p12 / PKCS12 keystore 必填，JKS/APK/IPA 不需要）">
                    <button id="btn-beian-extract" class="primary" disabled>提取备案信息</button>
                </div>
                <p class="muted" id="beian-file-hint"></p>
            </div>
            <div id="beian-result" class="card hidden">
                <h2>备案信息 <span id="beian-source-badges"></span></h2>
                <div id="beian-basic" class="beian-fields"></div>
                <h3 style="margin-top:18px">签名证书 <span id="beian-cert-switch"></span></h3>
                <div id="beian-cert-fields" class="beian-fields"></div>
                <h3 style="margin-top:18px">签名指纹 <button id="btn-beian-fmt" class="small" style="margin-left:6px">切换为空格分组格式</button></h3>
                <div id="beian-fingerprints" class="beian-fields"></div>
                <h3 style="margin-top:18px">公钥信息</h3>
                <div id="beian-public-key"></div>
                <div class="beian-actions">
                    <button id="btn-beian-copy-all" class="primary">复制备案信息摘要</button>
                </div>
            </div>
        </section>`;

/**
 * 组件初始化：绑定文件选择、提取按钮与结果区交互
 * @returns {void}
 */
export function init() {
  $('beian-file').addEventListener('change', (event) => {
    state.file = event.target.files[0] || null;
    $('btn-beian-extract').disabled = !state.file;
    $('beian-file-name').textContent = state.file
      ? state.file.name : '选择文件（APK / IPA / keystore / p12 / cer）';
    $('beian-file-hint').textContent = state.file
      ? `已选择：${state.file.name}（${fmtSize(state.file.size)}）` : '';
  });
  $('btn-beian-extract').addEventListener('click', (event) => {
    withLoading(event.currentTarget, '提取中...', extract);
  });
  $('btn-beian-fmt').addEventListener('click', toggleFingerprintFormat);
  $('btn-beian-copy-all').addEventListener('click', () => {
    copyText(buildSummaryText(), '备案信息摘要已复制');
  });
}

/**
 * 上传并提取备案信息
 * @returns {Promise<void>}
 */
async function extract() {
  if (!state.file) {
    toast('请先选择文件', true);
    return;
  }
  const password = $('beian-password').value;
  const data = await api(`/api/beian/extract?filename=${encodeURIComponent(state.file.name)}`, {
    method: 'PUT',
    headers: { 'x-beian-password': password },
    body: state.file,
  });
  state.result = data;
  state.certIndex = 0;
  state.spacedFingerprint = false;
  $('btn-beian-fmt').textContent = '切换为空格分组格式';
  $('beian-result').classList.remove('hidden');
  renderResult();
  toast('备案信息提取成功');
}

/**
 * 渲染结果区：来源徽章、基本信息、证书、指纹与公钥
 * @returns {void}
 */
function renderResult() {
  const { result } = state;
  renderSourceBadges(result);
  renderBasicInfo(result);
  renderCertSwitch(result);
  renderCertFields(result);
  renderFingerprints(result);
  renderPublicKey(result);
}

/**
 * 渲染来源徽章（平台 / 来源 / 格式 / 签名方案）
 * @param {Object} result 提取结果
 * @returns {void}
 */
function renderSourceBadges(result) {
  const badges = [];
  badges.push(`<span class="badge ${result.platform === 'android' ? 'ok' : ''}">${result.platform === 'android' ? 'Android' : 'iOS'}</span>`);
  badges.push(`<span class="badge">${SOURCE_LABELS[result.source] || result.source}</span>`);
  if (result.format) {
    badges.push(`<span class="badge">${escapeHtml(result.format)}</span>`);
  }
  if (result.alias) {
    badges.push(`<span class="badge">别名：${escapeHtml(result.alias)}</span>`);
  }
  for (const scheme of result.signatureSchemes) {
    badges.push(`<span class="badge ok">签名 ${escapeHtml(scheme)}</span>`);
  }
  if (result.certificates.length > 1) {
    badges.push(`<span class="badge warn">含证书链 ${result.certificates.length} 张</span>`);
  }
  if (result.multiAlias) {
    const others = (result.extraAliases || []).filter((a) => a !== result.alias);
    badges.push(`<span class="badge warn" title="${escapeHtml(others.join(', '))}">共 ${result.extraAliases.length} 个别名</span>`);
  }
  $('beian-source-badges').innerHTML = badges.join(' ');
}

/**
 * 渲染基本信息字段（包名 / 应用名 / TeamId）
 * @param {Object} result 提取结果
 * @returns {void}
 */
function renderBasicInfo(result) {
  const rows = [];
  const platformName = result.platform === 'android' ? '包名' : 'Bundle ID（包名）';
  if (result.packageName) {
    rows.push(fieldHtml(platformName, result.packageName, 'beian-package'));
  } else {
    rows.push(`<div class="beian-field"><label>${platformName}</label>
      <input id="beian-package-input" class="beian-value plain" style="flex:1"
        placeholder="文件中不含包名，请手动填写（复制摘要时会带上）"></div>`);
  }
  if (result.appName) {
    rows.push(fieldHtml('应用名称', result.appName, 'beian-app-name', true));
  }
  if (result.teamId) {
    rows.push(fieldHtml('TeamId', result.teamId, 'beian-team-id'));
  }
  rows.push(fieldHtml(KEY_USAGES[result.platform] || '签名证书', `共 ${result.certificates.length} 张，当前显示第 ${state.certIndex + 1} 张`, 'beian-cert-count', true));
  $('beian-basic').innerHTML = rows.join('');
}

/**
 * 渲染证书链切换按钮组（多证书时）
 * @param {Object} result 提取结果
 * @returns {void}
 */
function renderCertSwitch(result) {
  const container = $('beian-cert-switch');
  if (result.certificates.length <= 1) {
    container.innerHTML = '';
    return;
  }
  container.className = 'beian-certs-switch';
  container.innerHTML = result.certificates
    .map((_, index) => `<button class="small${index === state.certIndex ? ' active' : ''}"
      data-beian-cert="${index}">证书 ${index + 1}</button>`)
    .join('');
  container.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.certIndex = Number(btn.dataset.beianCert);
      renderResult();
    });
  });
}

/**
 * 渲染当前证书的常规字段（主题 / 颁发者 / 序列号 / 有效期 / 签名算法）
 * @param {Object} result 提取结果
 * @returns {void}
 */
function renderCertFields(result) {
  const cert = result.certificates[state.certIndex] || result.certificates[0];
  const rows = [];
  rows.push(fieldHtml('证书主题', cert.subject));
  rows.push(fieldHtml('颁发者', cert.issuer));
  rows.push(fieldHtml('序列号', cert.serialNumber));
  rows.push(fieldHtml('有效期始', formatCertDate(cert.validNotBefore), null, true));
  rows.push(fieldHtml('有效期至', formatCertDate(cert.validNotAfter), null, true));
  rows.push(fieldHtml('签名算法', cert.signatureAlgorithm, null, true));
  $('beian-cert-fields').innerHTML = rows.join('');
}

/**
 * 渲染签名指纹字段（MD5 / SHA-1 / SHA-256，支持连续与空格分组两种格式）
 * @param {Object} result 提取结果
 * @returns {void}
 */
function renderFingerprints(result) {
  const cert = result.certificates[state.certIndex] || result.certificates[0];
  const format = (fp) => (state.spacedFingerprint ? fp.spaced : fp.plain);
  const rows = [];
  rows.push(fieldHtml('MD5 签名', format(cert.fingerprints.md5)));
  rows.push(fieldHtml('SHA-1 签名', format(cert.fingerprints.sha1)));
  rows.push(fieldHtml('SHA-256 签名', format(cert.fingerprints.sha256)));
  $('beian-fingerprints').innerHTML = rows.join('');
}

/**
 * 渲染公钥信息（类型 / 指数 / 位数 / 模数 hex 与十进制）
 * @param {Object} result 提取结果
 * @returns {void}
 */
function renderPublicKey(result) {
  const cert = result.certificates[state.certIndex] || result.certificates[0];
  const pub = cert.publicKey;
  const container = $('beian-public-key');
  if (!pub.modulusHex) {
    container.innerHTML = `<div class="beian-field"><label>公钥类型</label>
      <div class="beian-value plain">${escapeHtml(pub.type)}（备案系统一般仅要求 RSA 公钥字符串，此类证书无模数字段）</div></div>`;
    return;
  }
  container.innerHTML = `
    ${fieldHtml('公钥类型', `${pub.type}（${pub.keySizeBits} 位，指数 ${escapeHtml(pub.exponent)}）`, null, true)}
    ${longFieldHtml('公钥字符串（十六进制）', pub.modulusHex, 'beian-modulus-hex')}
    ${longFieldHtml('公钥模数（十进制）', pub.modulusDecimal, 'beian-modulus-decimal')}`;
  growLongField('beian-modulus-hex');
  growLongField('beian-modulus-decimal');
}

/**
 * 切换指纹显示格式（连续 hex ↔ 两位一组空格分隔）并重渲染
 * @returns {void}
 */
function toggleFingerprintFormat() {
  state.spacedFingerprint = !state.spacedFingerprint;
  $('btn-beian-fmt').textContent = state.spacedFingerprint ? '切换为连续格式' : '切换为空格分组格式';
  renderFingerprints(state.result);
}

/**
 * 组装备案信息摘要纯文本（供一键复制）
 * @returns {string} 摘要文本
 */
function buildSummaryText() {
  const { result } = state;
  const cert = result.certificates[state.certIndex] || result.certificates[0];
  const packageInput = $('beian-package-input');
  const packageName = result.packageName || (packageInput ? packageInput.value.trim() : '');
  const lines = [
    '【App 备案信息】',
    `平台：${result.platform === 'android' ? 'Android' : 'iOS'}（${SOURCE_LABELS[result.source] || result.source}）`,
  ];
  if (packageName) {
    lines.push(`${result.platform === 'android' ? '包名' : 'Bundle ID'}：${packageName}`);
  }
  if (result.appName) {
    lines.push(`应用名称：${result.appName}`);
  }
  if (result.teamId) {
    lines.push(`TeamId：${result.teamId}`);
  }
  lines.push('【签名证书】');
  lines.push(`证书主题：${cert.subject}`);
  lines.push(`序列号：${cert.serialNumber}`);
  lines.push(`有效期始：${formatCertDate(cert.validNotBefore)}`);
  lines.push(`有效期至：${formatCertDate(cert.validNotAfter)}`);
  lines.push(`签名算法：${cert.signatureAlgorithm}`);
  lines.push('【签名指纹】');
  lines.push(`MD5：${cert.fingerprints.md5.plain}`);
  lines.push(`SHA-1：${cert.fingerprints.sha1.plain}`);
  lines.push(`SHA-256：${cert.fingerprints.sha256.plain}`);
  if (cert.publicKey.modulusHex) {
    lines.push('【公钥】');
    lines.push(`公钥类型：${cert.publicKey.type}（${cert.publicKey.keySizeBits} 位）`);
    lines.push(`公钥字符串（十六进制）：${cert.publicKey.modulusHex}`);
    lines.push(`公钥模数（十进制）：${cert.publicKey.modulusDecimal}`);
  }
  return lines.join('\n');
}

/**
 * 构造单行字段 HTML（短值，行内展示；值不进 HTML 属性）
 * @param {string} label 字段名
 * @param {string} value 字段值
 * @param {string|null} [id] 值元素 ID（可选）
 * @param {boolean} [plainValue] 值是否按普通文本展示（非等宽断行）
 * @returns {string} HTML
 */
function fieldHtml(label, value, id = null, plainValue = false) {
  const valueClass = plainValue ? 'beian-value plain' : 'beian-value';
  const idAttr = id ? ` id="${id}"` : '';
  return `<div class="beian-field"><label>${escapeHtml(label)}</label>
    <div class="${valueClass}"${idAttr}>${escapeHtml(value)}</div></div>`;
}

/**
 * 构造长值字段 HTML（textarea 展示，宽度占满）
 * @param {string} label 字段名
 * @param {string} value 长字段值
 * @param {string} id textarea ID
 * @returns {string} HTML
 */
function longFieldHtml(label, value, id) {
  return `<div class="form-row" style="margin-top:10px">
    <label>${escapeHtml(label)}</label>
    <textarea id="${id}" class="beian-textarea" rows="3" readonly>${escapeHtml(value)}</textarea>
  </div>`;
}

/**
 * 渲染后把长值字段 textarea 撑高到完整显示内容
 * @param {string} id textarea ID
 * @returns {void}
 */
function growLongField(id) {
  const textarea = $(id);
  if (textarea) {
    autoGrowTextarea(textarea);
  }
}

/**
 * 把 textarea 高度撑到完整显示内容（不留滚动条）
 * @param {HTMLTextAreaElement} textarea 目标输入域
 * @returns {void}
 */
function autoGrowTextarea(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight}px`;
}

/**
 * 复制文本到剪贴板
 * @param {string} text 要复制的文本
 * @param {string} [successMessage] 成功提示文案
 * @returns {Promise<void>}
 */
async function copyText(text, successMessage = '已复制') {
  if (!text) {
    toast('内容为空，无需复制', true);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(successMessage);
  } catch {
    toast('复制失败，请手动选择复制', true);
  }
}

/**
 * 格式化证书日期为本地可读文本
 * @param {string} iso ISO 时间字符串
 * @returns {string} 本地日期时间文本
 */
function formatCertDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso || '-';
  }
  return date.toLocaleString('zh-CN', { hour12: false });
}
