// 插件清单「界面部分」（extensions.com.agentrehub.ui）的解析与校验。
// 规则与桌面端、agentred、server 共用的 Go 实现 pluginspec/ui.go 保持一致。

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const UI_FIELD = 'extensions.com.agentrehub.ui';
export const UI_API_VERSION = 1;
export const MAX_UI_ENTRY_BYTES = 1 << 20;
export const MAX_UI_ASSET_BYTES = 10 << 20;
export const MAX_UI_ASSETS_TOTAL_BYTES = 20 << 20;

export const UI_ACTIONS = ['message', 'open-link', 'call', 'expand', 'draft', 'text', 'remote-images'];

const TAG_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
// 语言名只取 ASCII：两端都要按小写比对，非 ASCII 的大小写规则在 Go 与浏览器里不同。
const FENCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9+#._-]{0,31}$/;

const HTML_ELEMENTS = new Set(`
  a abbr acronym address applet area article aside audio b base basefont bdi bdo bgsound big blink
  blockquote body br button canvas caption center cite code col colgroup command content data datalist dd
  del details dfn dialog dir div dl dt element em embed fencedframe fieldset figcaption figure font footer
  form frame frameset geolocation h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe image img input ins
  isindex kbd keygen label legend li link listing main map mark marquee math menu menuitem meta meter
  multicol nav nextid nobr noembed noframes noscript object ol optgroup option output p param picture
  plaintext portal pre progress q rb rbc rp rt rtc ruby s samp script search section select
  selectedcontent shadow slot small source spacer span strike strong style sub summary sup svg table tbody
  td template textarea tfoot th thead time title tr track tt u ul var video wbr xmp
`.split(/\s+/).filter(Boolean));

function compareStrings(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function sortedUnique(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  return [...new Set(list)].sort(compareStrings);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function addError(errors, field, message) {
  errors.push(`${UI_FIELD}${field ? `.${field}` : ''}: ${message}`);
}

function fieldValue(raw) {
  return raw === undefined ? undefined : raw;
}

function cleanRelativePath(rel) {
  if (rel === '') return { path: '' };
  if (path.isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) {
    return { error: 'escape' };
  }
  const normalized = rel.replace(/\\/g, '/');
  let cleaned = path.posix.normalize(normalized);
  if (cleaned !== '.' && cleaned !== '/') {
    cleaned = cleaned.replace(/\/+$/, '') || '/';
  }
  if (cleaned === '..' || cleaned.startsWith('../')) {
    return { error: 'escape' };
  }
  return { path: cleaned };
}

function isWithinRoot(root, target) {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

function goExt(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const idx = base.lastIndexOf('.');
  return idx < 0 ? '' : base.slice(idx);
}

async function describeUIFile(rootReal, rel, field, maxBytes, errors) {
  if (rel === '') {
    addError(errors, field, '缺少必填字段');
    return null;
  }
  const checked = cleanRelativePath(rel);
  if (checked.error) {
    addError(errors, field, `路径不允许越界 (${rel})`);
    return null;
  }
  const cleaned = checked.path;
  const full = path.join(rootReal, ...(cleaned === '.' ? [] : cleaned.split('/')));

  try {
    const resolved = await fs.realpath(full);
    if (!isWithinRoot(rootReal, resolved)) {
      addError(errors, field, `符号链接越出插件目录 (${rel})`);
      return null;
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      try {
        const linfo = await fs.lstat(full);
        if (linfo.isSymbolicLink()) {
          const target = await fs.readlink(full);
          const candidate = path.isAbsolute(target)
            ? path.resolve(target)
            : path.resolve(path.dirname(full), target);
          if (!isWithinRoot(rootReal, candidate)) {
            addError(errors, field, `符号链接越出插件目录 (${rel})`);
            return null;
          }
        }
      } catch (lerr) {
        if (lerr?.code !== 'ENOENT') {
          addError(errors, field, `无法读取路径 (${rel}): ${lerr.message}`);
          return null;
        }
      }
    } else {
      addError(errors, field, `无法读取路径 (${rel}): ${err.message}`);
      return null;
    }
  }

  let st;
  try {
    st = await fs.stat(full);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      addError(errors, field, `文件不存在 (${rel})`);
    } else {
      addError(errors, field, `无法读取文件 (${rel}): ${err.message}`);
    }
    return null;
  }
  if (st.isDirectory()) {
    addError(errors, field, `必须为普通文件 (${rel})`);
    return null;
  }
  if (st.size > maxBytes) {
    addError(errors, field, `超过大小上限 ${maxBytes} 字节 (${rel})`);
    return null;
  }

  let data;
  try {
    data = await fs.readFile(full);
  } catch (err) {
    addError(errors, field, `无法读取文件 (${rel}): ${err.message}`);
    return null;
  }
  if (data.length > maxBytes) {
    addError(errors, field, `超过大小上限 ${maxBytes} 字节 (${rel})`);
    return null;
  }
  return {
    path: cleaned,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
    size: data.length,
  };
}

function validateDomainEntry(entry) {
  if (typeof entry !== 'string') return { error: 'invalid' };
  if (entry === '' || entry.trim() !== entry) return { error: 'invalid' };
  if (/[*?#@ \t\r\n]/.test(entry)) return { error: 'invalid' };

  let hostPort = entry;
  if (entry.includes('://')) {
    if (!entry.startsWith('https://')) return { error: 'invalid' };
    const rest = entry.slice('https://'.length);
    if (rest === '' || rest.includes('/')) return { error: 'invalid' };
    hostPort = rest;
  } else if (entry.includes('/')) {
    return { error: 'invalid' };
  }

  let host = hostPort;
  let port = '';
  const colon = hostPort.indexOf(':');
  if (colon >= 0) {
    host = hostPort.slice(0, colon);
    port = hostPort.slice(colon + 1);
    if (!/^[0-9]+$/.test(port)) return { error: 'invalid' };
    const n = Number.parseInt(port, 10);
    if (!(n >= 1 && n <= 65535)) return { error: 'invalid' };
  }

  if (host.length === 0 || host.length > 253) return { error: 'invalid' };
  for (const label of host.split('.')) {
    if (label.length === 0 || label.length > 63) return { error: 'invalid' };
    for (let i = 0; i < label.length; i++) {
      const c = label[i];
      if (!/[A-Za-z0-9-]/.test(c)) return { error: 'invalid' };
      if ((i === 0 || i === label.length - 1) && !/[A-Za-z0-9]/.test(c)) return { error: 'invalid' };
    }
  }

  let origin = `https://${host.toLowerCase()}`;
  if (port !== '') {
    const n = Number.parseInt(port, 10);
    if (n !== 443) origin += `:${n}`;
  }
  return { origin };
}

/**
 * 解析并校验插件的界面部分。没有这一节时返回 ui: null。
 * @param {string} dir 插件目录
 * @param {any} rawUI plugin.json 中的 extensions.com.agentrehub.ui
 * @param {{ hasServer?: boolean, skillNames?: string[] }} [opts]
 */
export async function parsePluginUI(dir, rawUI, opts = {}) {
  const errors = [];
  if (rawUI === undefined || rawUI === null) {
    return { ui: null, errors };
  }
  if (!isPlainObject(rawUI)) {
    addError(errors, '', '必须为对象');
    return { ui: null, errors };
  }

  let rootReal;
  try {
    rootReal = await fs.realpath(dir);
  } catch (err) {
    addError(errors, '', `无法读取插件目录: ${err.message}`);
    return { ui: null, errors };
  }

  const hasServer = Boolean(opts.hasServer);
  const skillNames = Array.isArray(opts.skillNames) ? opts.skillNames : [];

  // api：接口版本必须是正整数。
  let api = null;
  const rawApi = rawUI.api;
  if (rawApi === undefined || rawApi === null) {
    addError(errors, 'api', '缺少必填字段');
  } else if (typeof rawApi !== 'number' || !Number.isInteger(rawApi)) {
    addError(errors, 'api', `类型不正确 (${String(rawApi)})`);
  } else if (rawApi < 1) {
    addError(errors, 'api', `必须大于等于 1 (${rawApi})`);
  } else {
    api = rawApi;
  }
  const apiSupported = api !== null && api <= UI_API_VERSION;

  // entry
  let entryInfo = null;
  const rawEntry = rawUI.entry;
  if (rawEntry === undefined || rawEntry === null) {
    addError(errors, 'entry', '缺少必填字段');
  } else if (typeof rawEntry !== 'string') {
    addError(errors, 'entry', `类型不正确 (${typeof rawEntry})`);
  } else if (rawEntry === '') {
    addError(errors, 'entry', '缺少必填字段');
  } else {
    entryInfo = await describeUIFile(rootReal, rawEntry, 'entry', MAX_UI_ENTRY_BYTES, errors);
    if (entryInfo) {
      const ext = goExt(entryInfo.path).toLowerCase();
      if (ext !== '.html' && ext !== '.htm') {
        addError(errors, 'entry', `入口必须是 .html 文件 (${rawEntry})`);
        entryInfo = null;
      }
    }
  }

  // assets
  const assets = [];
  const rawAssets = rawUI.assets;
  if (rawAssets !== undefined && rawAssets !== null) {
    if (!Array.isArray(rawAssets)) {
      addError(errors, 'assets', '必须为字符串数组');
    } else {
      const seen = new Set(entryInfo ? [entryInfo.path] : []);
      let total = 0;
      let totalReported = false;
      for (let i = 0; i < rawAssets.length; i++) {
        const field = `assets[${i}]`;
        const rawAsset = rawAssets[i];
        let rel;
        if (rawAsset === null || rawAsset === undefined) {
          rel = '';
        } else if (typeof rawAsset !== 'string') {
          addError(errors, field, `类型不正确 (${typeof rawAsset})`);
          continue;
        } else {
          rel = rawAsset;
        }
        const info = await describeUIFile(rootReal, rel, field, MAX_UI_ASSET_BYTES, errors);
        if (!info) continue;
        if (seen.has(info.path)) {
          addError(errors, field, `重复的文件路径 (${info.path})`);
          continue;
        }
        seen.add(info.path);
        total += info.size;
        if (total > MAX_UI_ASSETS_TOTAL_BYTES) {
          if (!totalReported) {
            addError(errors, 'assets', `附带文件合计超过 ${MAX_UI_ASSETS_TOTAL_BYTES} 字节`);
            totalReported = true;
          }
          continue;
        }
        assets.push(info);
      }
      assets.sort((a, b) => compareStrings(a.path, b.path));
    }
  }

  // claims
  const claims = [];
  const unsupported = [];
  const rawClaims = rawUI.claims;
  if (rawClaims === undefined || rawClaims === null) {
    addError(errors, 'claims', '缺少必填字段');
  } else if (!Array.isArray(rawClaims)) {
    addError(errors, 'claims', '必须为数组');
  } else if (rawClaims.length === 0) {
    addError(errors, 'claims', '缺少必填字段');
  } else {
    for (let i = 0; i < rawClaims.length; i++) {
      const field = `claims[${i}]`;
      const raw = rawClaims[i];
      if (raw === null) {
        addError(errors, `${field}.placement`, '缺少必填字段');
        continue;
      }
      if (!isPlainObject(raw)) {
        addError(errors, field, '必须为对象');
        continue;
      }
      const placement = raw.placement;
      if (placement === undefined || placement === null || placement === '') {
        addError(errors, `${field}.placement`, '缺少必填字段');
        continue;
      }
      if (typeof placement !== 'string') {
        addError(errors, `${field}.placement`, `类型不正确 (${typeof placement})`);
        continue;
      }
      if (placement !== 'tag' && placement !== 'fence') {
        unsupported.push(placement);
        continue;
      }
      const declared = raw.name;
      if (declared === undefined || declared === null || declared === '') {
        addError(errors, `${field}.name`, '缺少必填字段');
        continue;
      }
      if (typeof declared !== 'string') {
        addError(errors, `${field}.name`, `类型不正确 (${typeof declared})`);
        continue;
      }
      let name = declared;
      if (placement === 'tag') {
        if (!TAG_NAME_RE.test(declared)) {
          addError(errors, `${field}.name`, `标签名称不合法 (${declared})`);
          continue;
        }
        if (HTML_ELEMENTS.has(declared)) {
          addError(errors, `${field}.name`, `不能使用标准网页标签名 (${declared})`);
          continue;
        }
      } else {
        if (!FENCE_NAME_RE.test(declared)) {
          addError(errors, `${field}.name`, `代码块名称不合法 (${declared})`);
          continue;
        }
        name = declared.toLowerCase();
      }
      if (claims.some((c) => c.placement === placement && c.name === name)) {
        addError(errors, `${field}.name`, `重复的接管内容 (${declared})`);
        continue;
      }
      claims.push({ placement, name });
    }
    claims.sort((a, b) => compareStrings(`${a.placement}:${a.name}`, `${b.placement}:${b.name}`));
  }

  // actions
  let actions = [];
  const rawActions = rawUI.actions;
  if (rawActions !== undefined && rawActions !== null) {
    if (!Array.isArray(rawActions)) {
      addError(errors, 'actions', '必须为字符串数组');
    } else {
      for (let i = 0; i < rawActions.length; i++) {
        const rawAction = rawActions[i];
        let action;
        if (rawAction === null || rawAction === undefined) {
          action = '';
        } else if (typeof rawAction !== 'string') {
          addError(errors, `actions[${i}]`, `类型不正确 (${typeof rawAction})`);
          continue;
        } else {
          action = rawAction;
        }
        if (apiSupported && !UI_ACTIONS.includes(action)) {
          addError(errors, `actions[${i}]`, `不支持的界面动作 (${action})`);
          continue;
        }
        actions.push(action);
      }
      actions = sortedUnique(actions);
    }
  }
  if (!hasServer && actions.includes('call')) {
    addError(errors, 'actions', 'call 需要插件声明 MCP 服务');
  }

  // domains
  const domains = [];
  const rawDomains = rawUI.domains;
  if (rawDomains !== undefined && rawDomains !== null) {
    if (!Array.isArray(rawDomains)) {
      addError(errors, 'domains', '必须为字符串数组');
    } else {
      for (let i = 0; i < rawDomains.length; i++) {
        const rawDomain = rawDomains[i];
        if (rawDomain !== null && rawDomain !== undefined && typeof rawDomain !== 'string') {
          addError(errors, `domains[${i}]`, `类型不正确 (${typeof rawDomain})`);
          continue;
        }
        const entry = rawDomain === null || rawDomain === undefined ? '' : rawDomain;
        const result = validateDomainEntry(entry);
        if (result.error) {
          addError(errors, `domains[${i}]`, `域名不合法 (${entry})`);
          continue;
        }
        domains.push(result.origin);
      }
    }
  }
  const normalizedDomains = sortedUnique(domains);

  // requiredBySkills
  const rawRequired = rawUI.requiredBySkills;
  if (rawRequired !== undefined && rawRequired !== null) {
    if (!Array.isArray(rawRequired)) {
      addError(errors, 'requiredBySkills', '必须为字符串数组');
    } else {
      for (let i = 0; i < rawRequired.length; i++) {
        const rawName = rawRequired[i];
        if (rawName !== null && rawName !== undefined && typeof rawName !== 'string') {
          addError(errors, `requiredBySkills[${i}]`, `类型不正确 (${typeof rawName})`);
          continue;
        }
        const name = rawName === null || rawName === undefined ? '' : rawName;
        if (!skillNames.includes(name)) {
          addError(errors, `requiredBySkills[${i}]`, `没有这个技能 (${name})`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ui: null, errors };
  }

  const ui = { api, entry: entryInfo };
  if (assets.length > 0) ui.assets = assets;
  if (claims.length > 0) ui.claims = claims;
  if (actions.length > 0) ui.actions = actions;
  if (normalizedDomains.length > 0) ui.domains = normalizedDomains;
  if (unsupported.length > 0) ui.unsupported_placements = sortedUnique(unsupported);
  return { ui, errors };
}

/**
 * 扫描插件目录下的技能名称（skills/<name>/SKILL.md）。
 * @param {string} dir
 */
export async function scanSkillNames(dir) {
  const skillsDir = path.join(dir, 'skills');
  let entries;
  try {
    entries = await fs.readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const entry of entries) {
    const subDir = path.join(skillsDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await fs.stat(subDir)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    try {
      await fs.access(path.join(subDir, 'SKILL.md'));
      names.push(entry.name);
    } catch {
      // 缺少 SKILL.md 的子目录不计入技能列表
    }
  }
  return names.sort(compareStrings);
}
