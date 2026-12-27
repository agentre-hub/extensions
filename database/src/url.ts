// 数据库连接地址解析、行数上限校验与敏感信息脱敏。

export const DEFAULT_MAX_ROWS = 200;
export const HARD_MAX_ROWS = 2000;

const PG_SSL_MODES = new Set(['disable', 'prefer', 'require', 'verify-full']);

export type Dialect = 'postgres' | 'mysql';

export interface ParsedDatabaseUrl {
  dialect: Dialect;
  host: string;
  port: number;
  user: string;
  password: string;
  /** 地址里写的原样，可能是百分号编码，脱敏时两种写法都要替换。 */
  rawPassword: string;
  database: string;
  sslMode: string;
}

function safeDecode(value: string): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parsePort(portStr: string, fallback: number): number {
  if (!portStr) return fallback;
  const num = Number(portStr);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error('数据库连接地址中的端口无效，请检查配置中的 URL（端口需为 1–65535）');
  }
  return num;
}

function parsePgSslMode(searchParams: URLSearchParams): string {
  const raw = searchParams.get('sslmode');
  if (raw === null || raw.trim() === '') {
    return 'prefer';
  }
  const mode = raw.trim().toLowerCase();
  if (!PG_SSL_MODES.has(mode)) {
    throw new Error(
      'PostgreSQL 的 sslmode 参数无效，仅支持 disable、prefer、require 或 verify-full，请修改 URL 配置后重试',
    );
  }
  return mode;
}

function parseMysqlSslMode(searchParams: URLSearchParams): string {
  const raw = searchParams.get('ssl');
  if (raw === null || raw.trim() === '') {
    return 'disable';
  }
  const mode = raw.trim().toLowerCase();
  if (mode === 'false' || mode === '0') return 'disable';
  if (mode === 'true' || mode === '1') return 'require';
  if (mode === 'verify') return 'verify';
  throw new Error(
    'MySQL 的 ssl 参数无效，仅支持 true、verify 或 false，请修改 URL 配置后重试',
  );
}

/** 解析并校验 PostgreSQL / MySQL 连接地址；任何错误都不包含原始 URL 或密码。 */
export function parseDatabaseUrl(rawUrl: string): ParsedDatabaseUrl {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('未配置数据库连接地址，请在插件设置中填写 URL（postgres://、postgresql:// 或 mysql://）');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('数据库连接地址格式无效，请使用 postgres://、postgresql:// 或 mysql:// 格式重新填写 URL');
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  let dialect: Dialect;
  let defaultPort: number;
  if (scheme === 'postgres' || scheme === 'postgresql') {
    dialect = 'postgres';
    defaultPort = 5432;
  } else if (scheme === 'mysql') {
    dialect = 'mysql';
    defaultPort = 3306;
  } else {
    throw new Error('不支持的数据库协议，仅支持 postgres://、postgresql:// 与 mysql://，请检查 URL 配置');
  }

  if (!parsed.hostname) {
    throw new Error('数据库连接地址缺少主机名，请检查插件设置中的 URL');
  }

  const port = parsePort(parsed.port, defaultPort);
  const database = safeDecode(parsed.pathname.replace(/^\/+/, ''));
  const user = safeDecode(parsed.username);
  const password = safeDecode(parsed.password);
  const sslMode =
    dialect === 'postgres'
      ? parsePgSslMode(parsed.searchParams)
      : parseMysqlSslMode(parsed.searchParams);

  return {
    dialect,
    host: parsed.hostname,
    port,
    user,
    password,
    rawPassword: parsed.password || '',
    database,
    sslMode,
  };
}

/** 解析并钳制最大返回行数：默认 200，硬上限 2000。 */
export function parseMaxRows(rawValue: unknown): number {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return DEFAULT_MAX_ROWS;
  }
  const num = Number(String(rawValue).trim());
  if (!Number.isFinite(num) || num < 1) {
    return DEFAULT_MAX_ROWS;
  }
  return Math.min(HARD_MAX_ROWS, Math.floor(num));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 清除错误文本中可能出现的完整连接串、密码及用户凭据。 */
export function redactSecrets(message: string, parsed?: ParsedDatabaseUrl, rawUrl?: string): string {
  let out = typeof message === 'string' ? message : String(message ?? '');
  const secrets: string[] = [];
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    secrets.push(rawUrl.trim());
  }
  if (parsed?.password) {
    secrets.push(parsed.password);
    try {
      const encoded = encodeURIComponent(parsed.password);
      if (encoded !== parsed.password) secrets.push(encoded);
    } catch {
      // 忽略编码异常
    }
  }
  if (parsed?.rawPassword && !secrets.includes(parsed.rawPassword)) {
    secrets.push(parsed.rawPassword);
  }
  // 先替换较长串，避免短子串破坏完整 URL 匹配
  secrets.sort((a, b) => b.length - a.length);
  for (const s of secrets) {
    if (!s) continue;
    out = out.replace(new RegExp(escapeRegExp(s), 'g'), '[已隐藏]');
  }
  // 兜底清除任意连接串与 user:pass@ 片段
  out = out.replace(/\b(?:postgres(?:ql)?|mysql):\/\/[^\s'"<>]+/gi, '[数据库连接地址已隐藏]');
  out = out.replace(/[^\s/@:'"]+:[^\s/@'"]+@/g, '[凭据已隐藏]@');
  return out;
}
