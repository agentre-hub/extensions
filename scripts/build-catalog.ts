// 根据根目录 index.json 生成市场目录 catalog.json，输出结构与 Go pluginstore.CatalogEntry 一致。

import fs from 'node:fs/promises';
import path from 'node:path';

import { errorInfo } from '../lib/errors.ts';
import { EXTENSION_NS } from './manifest.ts';
import type { AppDoc, ConfigDoc, IndexDoc, IndexItem, McpDoc, PluginDoc } from './manifest.ts';
import { parsePluginUI, scanSkillNames } from './ui-spec.ts';
import type { UIManifest } from './ui-spec.ts';

export const MAX_ICON_BYTES = 64 * 1024;

interface ConfigItem {
  key: string;
  title?: string;
  description?: string;
  type?: string;
  options?: string[];
  secret?: boolean;
  required?: boolean;
  default?: string;
  header?: { name: string; prefix?: string };
}

interface ServerItem {
  name: string;
  type: string;
  command?: string;
  args?: string[];
  url?: string;
  env_keys?: string[];
  header_keys?: string[];
}

interface PluginManifest {
  servers?: ServerItem[];
  config?: ConfigItem[];
  events?: string[];
  event_body?: boolean;
  callbacks?: string[];
  domains?: string[];
  permissions?: string[];
  display_name?: string;
  publisher?: string;
  categories?: string[];
  homepage?: string;
  placement?: string;
  skills?: string[];
  ui?: UIManifest;
}

interface CatalogEntry {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  icon?: string;
  path?: string;
  archive?: string;
  sha256?: string;
}

export interface PluginEntry extends CatalogEntry {
  kind: 'plugin';
  display_name?: string;
  publisher?: string;
  homepage?: string;
  categories?: string[];
  manifest?: PluginManifest;
}

export interface AppEntry extends CatalogEntry {
  kind: 'app';
  app_kind?: string;
  run?: string[];
  entry?: string;
  autostart?: boolean;
  config?: ConfigItem[];
  uses_agents?: boolean;
  visitor_aware?: boolean;
}

export interface Catalog {
  plugins: PluginEntry[];
  apps: AppEntry[];
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as T;
}

function sortedUnique(list: string[] | undefined): string[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  return [...new Set(list.filter((s) => typeof s === 'string'))].sort();
}

function sortedKeys(obj: object | undefined): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.keys(obj).sort();
}

function setIfNonEmpty<T, K extends keyof T>(target: T, key: K, val: T[K] | undefined | null): void {
  if (val === undefined || val === null) return;
  if (typeof val === 'string' && val === '') return;
  if (typeof val === 'boolean' && !val) return;
  if (Array.isArray(val) && val.length === 0) return;
  target[key] = val;
}

/** 读取目录内的 .svg/.png 图标并编码为 data URI（上限 64 KiB）。 */
export async function loadIconDataUri(dir: string, relPath: string): Promise<string> {
  if (!relPath) return '';
  const ext = path.extname(relPath).toLowerCase();
  const mime = ext === '.svg' ? 'image/svg+xml' : (ext === '.png' ? 'image/png' : '');
  if (!mime) {
    throw new Error(`不支持的图标格式：${relPath}`);
  }
  const full = path.resolve(dir, relPath);
  const relCheck = path.relative(path.resolve(dir), full);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`图标路径越界：${relPath}`);
  }
  const buf = await fs.readFile(full);
  if (buf.length > MAX_ICON_BYTES) {
    throw new Error(`图标体积超过 64 KiB：${relPath} (${buf.length} bytes)`);
  }
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/** 把 config 对象按作者声明顺序规范化为 syncwire.PluginConfigItem 数组。 */
export function normalizeConfig(rawConfig: ConfigDoc | undefined): ConfigItem[] {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return [];
  const out: ConfigItem[] = [];
  for (const [key, cf] of Object.entries(rawConfig)) {
    if (!cf || typeof cf !== 'object') continue;
    const item: ConfigItem = { key };
    setIfNonEmpty(item, 'title', cf.title);
    setIfNonEmpty(item, 'description', cf.description);
    setIfNonEmpty(item, 'type', cf.type || 'string');
    if (Array.isArray(cf.options) && cf.options.length > 0) {
      item.options = [...cf.options];
    }
    setIfNonEmpty(item, 'secret', Boolean(cf.secret));
    setIfNonEmpty(item, 'required', Boolean(cf.required));
    setIfNonEmpty(item, 'default', cf.default);
    if (cf.header && typeof cf.header === 'object' && cf.header.name) {
      const header: ConfigItem['header'] = { name: cf.header.name };
      setIfNonEmpty(header, 'prefix', cf.header.prefix);
      item.header = header;
    }
    out.push(item);
  }
  return out;
}

/** 规范化单个插件清单（对应 Go pluginspec.Normalize）。 */
export function normalizePluginManifest(
  pluginDoc: PluginDoc,
  mcpDoc: McpDoc | null,
  skillNames: string[] = [],
  ui: UIManifest | null = null,
): PluginManifest {
  const ext = pluginDoc?.extensions?.[EXTENSION_NS] || {};
  const events = sortedUnique(ext.events);
  const callbacks = sortedUnique(ext.callbacks);
  const domains = sortedUnique(ext.domains);
  const permissions = sortedUnique(ext.permissions);
  const categories = sortedUnique(ext.categories);
  const placement = (events.length > 0 || callbacks.length > 0)
    ? 'device'
    : (ext.placement || 'session');

  const manifest: PluginManifest = {};

  const rawServers = mcpDoc?.mcpServers;
  if (rawServers && typeof rawServers === 'object') {
    const serverNames = sortedKeys(rawServers);
    if (serverNames.length > 0) {
      manifest.servers = serverNames.map((name) => {
        const s = rawServers[name] || {};
        const item: ServerItem = { name, type: s.type || '' };
        setIfNonEmpty(item, 'command', s.command);
        if (Array.isArray(s.args) && s.args.length > 0) item.args = [...s.args];
        setIfNonEmpty(item, 'url', s.url);
        const envKeys = sortedKeys(s.env);
        if (envKeys.length > 0) item.env_keys = envKeys;
        const headerKeys = sortedKeys(s.headers);
        if (headerKeys.length > 0) item.header_keys = headerKeys;
        return item;
      });
    }
  }

  const config = normalizeConfig(ext.config);
  if (config.length > 0) manifest.config = config;
  if (events.length > 0) manifest.events = events;
  setIfNonEmpty(manifest, 'event_body', Boolean(ext.eventBody));
  if (callbacks.length > 0) manifest.callbacks = callbacks;
  if (domains.length > 0) manifest.domains = domains;
  if (permissions.length > 0) manifest.permissions = permissions;
  setIfNonEmpty(manifest, 'display_name', ext.displayName);
  setIfNonEmpty(manifest, 'publisher', ext.publisher);
  if (categories.length > 0) manifest.categories = categories;
  setIfNonEmpty(manifest, 'homepage', pluginDoc.homepage);
  setIfNonEmpty(manifest, 'placement', placement);
  const skills = sortedUnique(skillNames);
  if (skills.length > 0) manifest.skills = skills;
  if (ui) manifest.ui = ui;

  return manifest;
}

async function buildPluginEntry(rootDir: string, ie: IndexItem): Promise<PluginEntry> {
  const entry: PluginEntry = { id: ie.id, kind: 'plugin' };
  if (!ie.path) {
    setIfNonEmpty(entry, 'archive', ie.archive);
    setIfNonEmpty(entry, 'sha256', ie.sha256 ? String(ie.sha256).toLowerCase() : '');
    return entry;
  }
  const dir = path.join(rootDir, ie.path);
  const pluginDoc = await readJson<PluginDoc>(path.join(dir, 'plugin.json'));
  let mcpDoc: McpDoc | null = null;
  try {
    mcpDoc = await readJson<McpDoc>(path.join(dir, 'mcp.json'));
  } catch (err) {
    if (errorInfo(err).code !== 'ENOENT') throw err;
  }
  const skillNames = await scanSkillNames(dir);
  const ext = pluginDoc?.extensions?.[EXTENSION_NS] || {};
  const rawServers = mcpDoc?.mcpServers;
  const hasServer = rawServers !== undefined && rawServers !== null && typeof rawServers === 'object'
    && !Array.isArray(rawServers) && Object.keys(rawServers).length > 0;
  const { ui, errors: uiErrors } = await parsePluginUI(dir, ext.ui, { hasServer, skillNames });
  if (uiErrors.length > 0) {
    throw new Error(`plugins/${ie.id}/plugin.json: ${uiErrors.join('; ')}`);
  }
  const manifest = normalizePluginManifest(pluginDoc, mcpDoc, skillNames, ui);
  const iconUri = ext.icon ? await loadIconDataUri(dir, ext.icon) : '';

  setIfNonEmpty(entry, 'name', pluginDoc.name);
  setIfNonEmpty(entry, 'display_name', manifest.display_name);
  setIfNonEmpty(entry, 'description', pluginDoc.description);
  setIfNonEmpty(entry, 'version', pluginDoc.version);
  setIfNonEmpty(entry, 'publisher', manifest.publisher);
  setIfNonEmpty(entry, 'homepage', manifest.homepage);
  if (manifest.categories?.length) entry.categories = [...manifest.categories];
  setIfNonEmpty(entry, 'icon', iconUri);
  setIfNonEmpty(entry, 'path', ie.path);
  entry.manifest = manifest;
  return entry;
}

async function buildAppEntry(rootDir: string, ie: IndexItem): Promise<AppEntry> {
  const entry: AppEntry = { id: ie.id, kind: 'app' };
  if (!ie.path) {
    setIfNonEmpty(entry, 'archive', ie.archive);
    setIfNonEmpty(entry, 'sha256', ie.sha256 ? String(ie.sha256).toLowerCase() : '');
    return entry;
  }
  const dir = path.join(rootDir, ie.path);
  const appDoc = await readJson<AppDoc>(path.join(dir, 'app.json'));
  const iconUri = appDoc.icon ? await loadIconDataUri(dir, appDoc.icon) : '';
  const entryPath = appDoc.kind === 'program' ? (appDoc.entry || '/') : (appDoc.entry || '');
  const config = normalizeConfig(appDoc.config);

  setIfNonEmpty(entry, 'name', appDoc.name);
  setIfNonEmpty(entry, 'description', appDoc.description);
  setIfNonEmpty(entry, 'version', appDoc.version);
  setIfNonEmpty(entry, 'icon', iconUri);
  setIfNonEmpty(entry, 'path', ie.path);
  setIfNonEmpty(entry, 'app_kind', appDoc.kind);
  if (Array.isArray(appDoc.run) && appDoc.run.length > 0) entry.run = [...appDoc.run];
  setIfNonEmpty(entry, 'entry', entryPath);
  setIfNonEmpty(entry, 'autostart', Boolean(appDoc.autostart));
  if (config.length > 0) entry.config = config;
  setIfNonEmpty(entry, 'uses_agents', Boolean(appDoc.usesAgents));
  setIfNonEmpty(entry, 'visitor_aware', Boolean(appDoc.visitorAware));
  return entry;
}

/** 构建完整的市场目录对象。 */
export async function buildCatalog(rootDir: string): Promise<Catalog> {
  const idx = await readJson<IndexDoc>(path.join(rootDir, 'index.json'));
  const plugins: PluginEntry[] = [];
  for (const ie of Array.isArray(idx.plugins) ? idx.plugins : []) {
    plugins.push(await buildPluginEntry(rootDir, ie));
  }
  const apps: AppEntry[] = [];
  for (const ie of Array.isArray(idx.apps) ? idx.apps : []) {
    apps.push(await buildAppEntry(rootDir, ie));
  }
  return { plugins, apps };
}

/** 确定性格式化 catalog.json 文本。 */
export function formatCatalog(catalog: Catalog): string {
  return JSON.stringify(catalog, null, 2) + '\n';
}

if (import.meta.main) {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const catalog = await buildCatalog(rootDir);
  const outPath = path.join(rootDir, 'catalog.json');
  await fs.writeFile(outPath, formatCatalog(catalog), 'utf8');
  process.stdout.write(`已生成 catalog.json（${catalog.plugins.length} 个插件，${catalog.apps.length} 个应用）\n`);
}
