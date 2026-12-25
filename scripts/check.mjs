// 仓库校验脚本：按清单契约校验 index.json 中的全部插件与应用、符号链接、lib 副本同步与 catalog.json 新鲜度。

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkSync, PLUGIN_LIB_FILES } from '../lib/sync.mjs';
import { buildCatalog, formatCatalog, MAX_ICON_BYTES } from './build-catalog.mjs';
import { parsePluginUI, scanSkillNames } from './ui-spec.mjs';

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const CONFIG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const VAR_RE = /\$\{([^}]*)\}/g;
const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_WEB_HTML_BYTES = 1024 * 1024;

const ALLOWED_PLACEMENTS = new Set(['session', 'device']);
const ALLOWED_EVENTS = new Set(['turn.ended', 'session.waiting', 'session.failed', 'app.stopped']);
const ALLOWED_CALLBACKS = new Set(['reply', 'approve', 'create']);
const ALLOWED_CONFIG_TYPES = new Set(['string', 'number', 'boolean', 'select']);
const ALLOWED_SERVER_TYPES = new Set(['stdio', 'http']);
const ALLOWED_APP_KINDS = new Set(['program', 'web']);
const APP_PANEL_SLOTS = new Set(['rightTop', 'rightBottom', 'bottomLeft', 'bottomRight']);
const APP_PANEL_PERMISSIONS = new Set(['clipboard-read', 'clipboard-write', 'fullscreen']);
const ALLOWED_VARS = new Set(['PLUGIN_ROOT', 'PLUGIN_DATA']);

const RESERVED_CONFIG_KEYS = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SHELL',
  'NODE_OPTIONS', 'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYOPT', 'PERL5OPT',
  'BASH_ENV', 'ENV', 'GIT_SSH_COMMAND', 'HTTP_PROXY', 'HTTPS_PROXY',
  'ALL_PROXY', 'NO_PROXY',
]);
const RESERVED_PREFIXES = ['LD_', 'DYLD_', 'PLUGIN_', 'AGENTRE_'];
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie']);

function isReservedConfigKey(key) {
  const upper = key.toUpperCase();
  if (RESERVED_CONFIG_KEYS.has(upper)) return true;
  return RESERVED_PREFIXES.some((p) => upper.startsWith(p));
}

function validateRelativePath(rel, label, errors) {
  if (typeof rel !== 'string' || rel.trim() === '') {
    errors.push(`${label}: 路径不能为空`);
    return false;
  }
  if (path.isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) {
    errors.push(`${label}: 不允许绝对路径 (${rel})`);
    return false;
  }
  const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (norm === '..' || norm.startsWith('../')) {
    errors.push(`${label}: 路径不允许越界 (${rel})`);
    return false;
  }
  return true;
}

async function checkNoSymlinks(dir, label, errors) {
  let rootReal;
  try {
    rootReal = await fs.realpath(dir);
  } catch (err) {
    errors.push(`${label}: 无法读取目录 ${dir}: ${err.message}`);
    return;
  }
  const isWithinRoot = (target) => target === rootReal || target.startsWith(rootReal + path.sep);

  async function walk(current) {
    let entries;
    try {
      entries = await fs.readdir(current);
    } catch (err) {
      errors.push(`${label}: 无法读取目录 ${current}: ${err.message}`);
      return;
    }
    for (const name of entries) {
      // .gitignore 排除的本地依赖与版本控制目录不随仓库发布，跳过其中的包管理器符号链接
      if (name === 'node_modules' || name === '.git') continue;
      const full = path.join(current, name);
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        // 指向插件目录内的符号链接按目标核对（与插件清单规则一致），越出目录的拒绝。
        let escapes = false;
        try {
          const resolved = await fs.realpath(full);
          if (!isWithinRoot(resolved)) escapes = true;
        } catch (err) {
          if (err?.code === 'ENOENT') {
            try {
              const target = await fs.readlink(full);
              const candidate = path.isAbsolute(target)
                ? path.resolve(target)
                : path.resolve(path.dirname(full), target);
              if (!isWithinRoot(candidate)) escapes = true;
            } catch {
              escapes = true;
            }
          } else {
            escapes = true;
          }
        }
        if (escapes) {
          errors.push(`${label}: 符号链接越出目录 (${path.relative(dir, full)})`);
        }
        continue;
      }
      if (st.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(dir);
}

async function checkIcon(dir, relIcon, label, errors) {
  if (!relIcon) return;
  if (!validateRelativePath(relIcon, `${label}.icon`, errors)) return;
  const ext = path.extname(relIcon).toLowerCase();
  if (ext !== '.svg' && ext !== '.png') {
    errors.push(`${label}.icon: 仅支持 .svg 或 .png 图标 (${relIcon})`);
    return;
  }
  const full = path.resolve(dir, relIcon);
  const rel = path.relative(path.resolve(dir), full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    errors.push(`${label}.icon: 图标路径越界 (${relIcon})`);
    return;
  }
  try {
    const st = await fs.lstat(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      errors.push(`${label}.icon: 图标必须为普通文件 (${relIcon})`);
      return;
    }
    if (st.size === 0 || st.size > MAX_ICON_BYTES) {
      errors.push(`${label}.icon: 图标大小须在 1 B 到 64 KiB 之间 (${st.size} B)`);
    }
  } catch {
    errors.push(`${label}.icon: 图标文件不存在 (${relIcon})`);
  }
}

function checkConfig(rawConfig, label, errors) {
  if (rawConfig === undefined || rawConfig === null) return;
  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    errors.push(`${label}.config: 必须为对象`);
    return;
  }
  for (const [key, cf] of Object.entries(rawConfig)) {
    const prefix = `${label}.config.${key}`;
    if (!CONFIG_KEY_RE.test(key)) {
      errors.push(`${prefix}: 配置键名格式不合法`);
    }
    if (isReservedConfigKey(key)) {
      errors.push(`${prefix}: 不允许使用保留环境变量名`);
    }
    if (!cf || typeof cf !== 'object' || Array.isArray(cf)) {
      errors.push(`${prefix}: 配置项定义必须为对象`);
      continue;
    }
    const type = cf.type || 'string';
    if (!ALLOWED_CONFIG_TYPES.has(type)) {
      errors.push(`${prefix}.type: 不支持的类型 (${type})`);
    }
    if (type === 'select' && (!Array.isArray(cf.options) || cf.options.length === 0)) {
      errors.push(`${prefix}.options: select 类型必须提供非空 options`);
    }
    if (cf.secret && cf.default !== undefined && cf.default !== '') {
      errors.push(`${prefix}.default: 密钥配置项不能设置默认值`);
    }
    if (cf.header !== undefined && cf.header !== null) {
      if (typeof cf.header !== 'object' || !cf.header.name || !HTTP_TOKEN_RE.test(cf.header.name)) {
        errors.push(`${prefix}.header.name: HTTP 请求头名称不合法`);
      } else if (FORBIDDEN_HEADERS.has(cf.header.name.toLowerCase())) {
        errors.push(`${prefix}.header.name: 不允许设置受保护的请求头 (${cf.header.name})`);
      }
      if (cf.header.prefix && /[\r\n]/.test(String(cf.header.prefix))) {
        errors.push(`${prefix}.header.prefix: 不能包含换行符`);
      }
    }
  }
}

function checkAllowedPlaceholders(value, label, errors) {
  if (typeof value !== 'string') return;
  for (const match of value.matchAll(VAR_RE)) {
    if (!ALLOWED_VARS.has(match[1])) {
      errors.push(`${label}: 不允许的占位符 \${${match[1]}}（仅允许 \${PLUGIN_ROOT} 和 \${PLUGIN_DATA}）`);
    }
  }
}

async function checkMcpJson(dir, label, errors) {
  const mcpPath = path.join(dir, 'mcp.json');
  let raw;
  try {
    raw = await fs.readFile(mcpPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { hasStdio: false, hasServer: false, rootFiles: [] };
    errors.push(`${label}/mcp.json: 读取失败 (${err.message})`);
    return { hasStdio: false, hasServer: false, rootFiles: [] };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    errors.push(`${label}/mcp.json: JSON 解析失败 (${err.message})`);
    return { hasStdio: false, hasServer: false, rootFiles: [] };
  }
  if (!doc || typeof doc !== 'object' || !doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
    errors.push(`${label}/mcp.json: 缺少 mcpServers 对象`);
    return { hasStdio: false, hasServer: false, rootFiles: [] };
  }
  let hasStdio = false;
  const rootFiles = [];
  const hasServer = Object.keys(doc.mcpServers).length > 0;
  for (const [name, srv] of Object.entries(doc.mcpServers)) {
    const prefix = `${label}/mcp.json mcpServers.${name}`;
    if (!srv || typeof srv !== 'object') {
      errors.push(`${prefix}: 必须为对象`);
      continue;
    }
    if (!ALLOWED_SERVER_TYPES.has(srv.type)) {
      errors.push(`${prefix}.type: 不支持的服务类型 (${srv.type})`);
      continue;
    }
    if (srv.type === 'stdio') {
      hasStdio = true;
      if (typeof srv.command !== 'string' || srv.command.trim() === '') {
        errors.push(`${prefix}.command: stdio 服务必须提供 command`);
      } else {
        if (VAR_RE.test(srv.command)) {
          errors.push(`${prefix}.command: command 不允许使用占位符`);
        }
        VAR_RE.lastIndex = 0;
        validateRelativePath(srv.command, `${prefix}.command`, errors);
      }
      if (srv.args !== undefined) {
        if (!Array.isArray(srv.args)) {
          errors.push(`${prefix}.args: 必须为字符串数组`);
        } else {
          srv.args.forEach((arg, idx) => {
            checkAllowedPlaceholders(arg, `${prefix}.args[${idx}]`, errors);
            if (typeof arg === 'string' && arg.startsWith('${PLUGIN_ROOT}/') && !arg.includes('${', '${PLUGIN_ROOT}/'.length)) {
              rootFiles.push(arg.slice('${PLUGIN_ROOT}/'.length));
            }
          });
        }
      }
      if (srv.env && typeof srv.env === 'object') {
        for (const [k, v] of Object.entries(srv.env)) {
          checkAllowedPlaceholders(v, `${prefix}.env.${k}`, errors);
        }
      }
      if (srv.cwd) {
        checkAllowedPlaceholders(srv.cwd, `${prefix}.cwd`, errors);
      }
    } else if (srv.type === 'http') {
      if (typeof srv.url !== 'string' || srv.url.trim() === '') {
        errors.push(`${prefix}.url: http 服务必须提供 url`);
      } else {
        try {
          const u = new URL(srv.url);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            errors.push(`${prefix}.url: 仅支持 http/https (${srv.url})`);
          }
        } catch {
          errors.push(`${prefix}.url: URL 不合法 (${srv.url})`);
        }
      }
    }
  }
  return { hasStdio, hasServer, rootFiles };
}

async function checkBuildOutputs(dir, label, rootFiles, errors) {
  if (rootFiles.length === 0) return;
  let pkg;
  try {
    pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    errors.push(`${label}/package.json: 读取或解析失败 (${err.message})`);
    return;
  }
  if (typeof pkg?.scripts?.build !== 'string' || pkg.scripts.build.trim() === '') return;

  for (const rel of rootFiles) {
    if (!validateRelativePath(rel, `${label} 构建产物`, errors)) continue;
    const full = path.resolve(dir, rel);
    const relCheck = path.relative(path.resolve(dir), full);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      errors.push(`${label}: 构建产物路径越界 (${rel})`);
      continue;
    }
    try {
      const st = await fs.lstat(full);
      if (st.isSymbolicLink() || !st.isFile()) {
        errors.push(`${label}: 构建产物不是普通文件 (${rel})`);
      }
    } catch {
      errors.push(`${label}: 构建产物不存在 (${rel})`);
    }
  }
}

async function checkPluginDir(rootDir, ie, errors) {
  const dir = path.join(rootDir, ie.path);
  const label = `plugins/${ie.id}`;
  await checkNoSymlinks(dir, label, errors);

  let doc;
  try {
    doc = JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8'));
  } catch (err) {
    errors.push(`${label}/plugin.json: 读取或解析失败 (${err.message})`);
    return;
  }

  if (typeof doc.name !== 'string' || doc.name.trim() === '') {
    errors.push(`${label}/plugin.json: 缺少必填字段 name`);
  }
  if (typeof doc.version !== 'string' || doc.version.trim() === '') {
    errors.push(`${label}/plugin.json: 缺少必填字段 version`);
  }

  const ext = doc.extensions?.['com.agentrehub'] || {};
  if (ext.placement !== undefined && ext.placement !== '' && !ALLOWED_PLACEMENTS.has(ext.placement)) {
    errors.push(`${label}/plugin.json: placement 值非法 (${ext.placement})`);
  }
  for (const ev of Array.isArray(ext.events) ? ext.events : []) {
    if (!ALLOWED_EVENTS.has(ev)) {
      errors.push(`${label}/plugin.json: 不支持的事件类型 (${ev})`);
    }
  }
  for (const cb of Array.isArray(ext.callbacks) ? ext.callbacks : []) {
    if (!ALLOWED_CALLBACKS.has(cb)) {
      errors.push(`${label}/plugin.json: 不支持的回调能力 (${cb})`);
    }
  }

  await checkIcon(dir, ext.icon, `${label}/plugin.json`, errors);
  checkConfig(ext.config, `${label}/plugin.json`, errors);

  const { hasStdio, hasServer, rootFiles } = await checkMcpJson(dir, label, errors);
  if (Array.isArray(ext.callbacks) && ext.callbacks.length > 0 && !hasStdio) {
    errors.push(`${label}: 声明了 callbacks 但缺少 stdio MCP 服务`);
  }

  const skillNames = await scanSkillNames(dir);
  const { errors: uiErrors } = await parsePluginUI(dir, ext.ui, { hasServer, skillNames });
  for (const err of uiErrors) {
    errors.push(`${label}/plugin.json: ${err}`);
  }

  await checkBuildOutputs(dir, label, rootFiles, errors);
}

// 任何一项不合契约，Agentre 都会拒收整份应用清单。值为 null 等于没写。
function checkAppPanel(doc, label, errors) {
  if (typeof (doc.shareable ?? true) !== 'boolean') {
    errors.push(`${label}.shareable: 必须为 true 或 false`);
  }
  const panel = doc.panel ?? {};
  if (typeof panel !== 'object' || Array.isArray(panel)) {
    errors.push(`${label}.panel: 必须为对象`);
    return;
  }
  if (!APP_PANEL_SLOTS.has(panel.defaultSlot ?? 'rightTop')) {
    errors.push(`${label}.panel.defaultSlot: 不支持的位置 (${panel.defaultSlot})`);
  }
  if (typeof (panel.follow ?? true) !== 'boolean') {
    errors.push(`${label}.panel.follow: 必须为 true 或 false`);
  }
  const permissions = panel.permissions ?? [];
  if (!Array.isArray(permissions)) {
    errors.push(`${label}.panel.permissions: 必须为数组`);
    return;
  }
  for (const p of permissions) {
    if (!APP_PANEL_PERMISSIONS.has(p)) {
      errors.push(`${label}.panel.permissions: 不支持的权限 (${p})`);
    }
  }
}

async function checkAppDir(rootDir, ie, errors) {
  const dir = path.join(rootDir, ie.path);
  const label = `apps/${ie.id}`;
  await checkNoSymlinks(dir, label, errors);

  let doc;
  try {
    doc = JSON.parse(await fs.readFile(path.join(dir, 'app.json'), 'utf8'));
  } catch (err) {
    errors.push(`${label}/app.json: 读取或解析失败 (${err.message})`);
    return;
  }

  if (typeof doc.id !== 'string' || !KEY_RE.test(doc.id)) {
    errors.push(`${label}/app.json: id 缺失或格式非法`);
  } else if (doc.id !== ie.id) {
    errors.push(`${label}/app.json: id (${doc.id}) 与 index.json (${ie.id}) 不一致`);
  }
  if (typeof doc.name !== 'string' || doc.name.trim() === '') {
    errors.push(`${label}/app.json: 缺少必填字段 name`);
  }
  if (typeof doc.version !== 'string' || doc.version.trim() === '') {
    errors.push(`${label}/app.json: 缺少必填字段 version`);
  }
  if (!ALLOWED_APP_KINDS.has(doc.kind)) {
    errors.push(`${label}/app.json: kind 必须为 program 或 web (${doc.kind})`);
  } else if (doc.kind === 'program') {
    if (!Array.isArray(doc.run) || doc.run.length === 0 || typeof doc.run[0] !== 'string' || doc.run[0].trim() === '') {
      errors.push(`${label}/app.json: program 应用必须提供非空 run 命令`);
    }
    if (doc.entry !== undefined && doc.entry !== '' && !String(doc.entry).startsWith('/')) {
      errors.push(`${label}/app.json: entry 必须以 / 开头 (${doc.entry})`);
    }
  } else if (doc.kind === 'web') {
    if (typeof doc.html !== 'string' || doc.html.trim() === '') {
      errors.push(`${label}/app.json: web 应用必须提供 html 文件路径`);
    } else if (validateRelativePath(doc.html, `${label}/app.json.html`, errors)) {
      try {
        const st = await fs.lstat(path.resolve(dir, doc.html));
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_WEB_HTML_BYTES) {
          errors.push(`${label}/app.json.html: html 文件不合法或超过 1 MiB`);
        }
      } catch {
        errors.push(`${label}/app.json.html: html 文件不存在 (${doc.html})`);
      }
    }
  }

  await checkIcon(dir, doc.icon, `${label}/app.json`, errors);
  checkConfig(doc.config, `${label}/app.json`, errors);
  checkAppPanel(doc, `${label}/app.json`, errors);
}

function checkIndexSection(sectionName, list, errors) {
  if (!Array.isArray(list)) {
    errors.push(`index.json.${sectionName}: 必须为数组`);
    return [];
  }
  const seen = new Set();
  const valid = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const prefix = `index.json.${sectionName}[${i}]`;
    if (!item || typeof item !== 'object') {
      errors.push(`${prefix}: 必须为对象`);
      continue;
    }
    if (typeof item.id !== 'string' || !KEY_RE.test(item.id)) {
      errors.push(`${prefix}.id: 格式非法 (${item.id})`);
      continue;
    }
    if (seen.has(item.id)) {
      errors.push(`${prefix}.id: 重复的标识 (${item.id})`);
      continue;
    }
    seen.add(item.id);
    const hasPath = typeof item.path === 'string' && item.path.trim() !== '';
    const hasArchive = typeof item.archive === 'string' && item.archive.trim() !== '';
    if (hasPath === hasArchive) {
      errors.push(`${prefix}: path 与 archive 必须且只能提供其一`);
      continue;
    }
    if (hasPath) {
      if (!validateRelativePath(item.path, `${prefix}.path`, errors)) continue;
    } else {
      try {
        const u = new URL(item.archive);
        if (u.protocol !== 'https:') errors.push(`${prefix}.archive: 必须为 https 地址`);
      } catch {
        errors.push(`${prefix}.archive: URL 不合法`);
      }
      if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
        errors.push(`${prefix}.sha256: 必须为 64 位十六进制校验值`);
      }
    }
    valid.push(item);
  }
  return valid;
}

/**
 * 校验整个仓库的清单、文件边界、lib 副本与 catalog.json 新鲜度。
 * @param {string} rootDir
 * @param {{ libTargets?: Record<string, string[]> }} [opts]
 */
export async function checkRepo(rootDir, opts = {}) {
  const errors = [];

  let idx;
  try {
    idx = JSON.parse(await fs.readFile(path.join(rootDir, 'index.json'), 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`index.json 读取或解析失败：${err.message}`] };
  }

  const plugins = checkIndexSection('plugins', idx.plugins, errors);
  const apps = checkIndexSection('apps', idx.apps, errors);

  for (const pe of plugins) {
    if (pe.path) await checkPluginDir(rootDir, pe, errors);
  }
  for (const ae of apps) {
    if (ae.path) await checkAppDir(rootDir, ae, errors);
  }

  // 检查公共 lib 副本是否与根 lib/ 完全一致（覆盖 sync.mjs 声明及各插件目录自带的 lib/ 副本）
  const libTargets = opts.libTargets || PLUGIN_LIB_FILES;
  const diffs = new Set(await checkSync(rootDir, libTargets));
  const rootLibDir = path.join(rootDir, 'lib');
  let rootLibFiles = new Set();
  try {
    rootLibFiles = new Set(await fs.readdir(rootLibDir));
  } catch {
    // 临时测试目录可能无额外 lib 文件
  }
  for (const ie of [...plugins, ...apps]) {
    if (!ie.path) continue;
    const subLibDir = path.join(rootDir, ie.path, 'lib');
    let subFiles;
    try {
      subFiles = await fs.readdir(subLibDir);
    } catch {
      continue;
    }
    for (const file of subFiles) {
      if (!rootLibFiles.has(file)) continue;
      const rel = `${ie.path}/lib/${file}`;
      try {
        const [a, b] = await Promise.all([
          fs.readFile(path.join(rootLibDir, file)),
          fs.readFile(path.join(subLibDir, file)),
        ]);
        if (!a.equals(b)) diffs.add(rel);
      } catch {
        diffs.add(rel);
      }
    }
  }
  for (const rel of diffs) {
    errors.push(`公共库副本不一致：${rel}（请与根 lib/ 保持一致）`);
  }

  // 检查 catalog.json 是否存在且与当前清单一致
  if (errors.length === 0) {
    try {
      const expected = formatCatalog(await buildCatalog(rootDir));
      const actual = await fs.readFile(path.join(rootDir, 'catalog.json'), 'utf8');
      if (actual !== expected) {
        errors.push('catalog.json 已过期，请运行 node scripts/build-catalog.mjs 重新生成');
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        errors.push('缺少 catalog.json，请运行 node scripts/build-catalog.mjs 生成');
      } else {
        errors.push(`catalog.json 校验失败：${err.message}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    counts: { plugins: plugins.length, apps: apps.length },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const res = await checkRepo(rootDir);
  if (!res.ok) {
    process.stderr.write(`校验失败（共 ${res.errors.length} 项）：\n- ${res.errors.join('\n- ')}\n`);
    process.exit(1);
  }
  process.stdout.write(`校验通过：${res.counts.plugins} 个插件，${res.counts.apps} 个应用，catalog.json 与公共库副本均为最新。\n`);
}
