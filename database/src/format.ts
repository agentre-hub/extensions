// 查询结果无损格式化、文本表格渲染与数据库错误脱敏映射。

import { errorInfo } from '../../lib/errors.ts';
import type { ErrorInfo } from '../../lib/errors.ts';
import type { Column, ResultSet } from './types.ts';
import { redactSecrets } from './url.ts';
import type { ParsedDatabaseUrl } from './url.ts';

export const MAX_CELL_BYTES = 10 * 1024;
export const MODEL_TABLE_MAX_ROWS = 50;
export const RESULT_RESOURCE_URI = 'ui://database/result.html';

const TRUNCATE_SUFFIX = '…（已截断，超过 10 KB）';
const TRUNCATE_SUFFIX_BYTES = Buffer.byteLength(TRUNCATE_SUFFIX, 'utf8');

function capUtf8(str: string, maxBytes = MAX_CELL_BYTES): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
    return str;
  }
  const budget = Math.max(0, maxBytes - TRUNCATE_SUFFIX_BYTES);
  let bytes = 0;
  let endIndex = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  return str.slice(0, endIndex) + TRUNCATE_SUFFIX;
}

/** 将数据库单元格值无损转换为文本或 null，并限制单个单元格不超过 10 KB。 */
export function formatCellValue(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return capUtf8(value);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    // 超过 10 KB 的二进制只解码前缀字节，避免先把超大 Blob 转成 hex 字符串占满内存
    const maxRawBytes = Math.ceil((MAX_CELL_BYTES - 2) / 2) + 1;
    const hex = '\\x' + buf.subarray(0, maxRawBytes).toString('hex');
    return capUtf8(hex);
  }
  if (typeof value === 'bigint' || typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  try {
    return capUtf8(JSON.stringify(value));
  } catch {
    return capUtf8(String(value));
  }
}

/** 流式收集最多 maxRows 行，多探测 1 行以判定是否截断，避免全量读入内存。 */
export async function collectCappedRows(
  source: AsyncIterable<unknown[]>,
  maxRows: number,
): Promise<Pick<ResultSet, 'rows' | 'truncated'>> {
  const rows: ResultSet['rows'] = [];
  let truncated = false;
  for await (const rawRow of source) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    rows.push(rawRow.map((cell) => formatCellValue(cell)));
  }
  return { rows, truncated };
}

function formatPreviewCell(value: string | null): string {
  if (value === null) return 'NULL';
  const flat = value.replace(/\r?\n/g, '↵').replace(/\|/g, '\\|');
  return flat.length > 120 ? flat.slice(0, 117) + '…' : flat;
}

function buildCompactTable(columns: Column[], rows: ResultSet['rows']): string {
  if (columns.length === 0) {
    return '（查询未返回列）';
  }
  if (rows.length === 0) {
    return `| ${columns.map((c) => formatPreviewCell(c.name)).join(' | ')} |\n（无匹配行）`;
  }
  const previewRows = rows.slice(0, MODEL_TABLE_MAX_ROWS);
  const header = `| ${columns.map((c) => formatPreviewCell(c.name)).join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = previewRows.map(
    (row) => `| ${row.map((cell) => formatPreviewCell(cell)).join(' | ')} |`,
  );
  return [header, sep, ...body].join('\n');
}

interface QueryResultInput extends ResultSet {
  maxRows?: number;
  title?: string;
}

/**
 * 组装 MCP 工具返回结果（摘要 + 最多 50 行紧凑文本表 + structuredContent + 页面 URI）。
 */
export function formatQueryResult({ columns, rows, truncated, maxRows, title }: QueryResultInput) {
  const parts: string[] = [];
  if (title) parts.push(title);
  const truncNote = truncated ? `（已达到上限 ${maxRows ?? rows.length} 行，结果已截断）` : '';
  const previewNote =
    rows.length > MODEL_TABLE_MAX_ROWS
      ? `；下方文本仅预览前 ${MODEL_TABLE_MAX_ROWS} 行，完整 ${rows.length} 行见结果表格页面。`
      : '。';
  parts.push(`共返回 ${rows.length} 行、${columns.length} 列${truncNote}${previewNote}`);
  parts.push('');
  parts.push(buildCompactTable(columns, rows));

  return {
    content: [{ type: 'text', text: parts.join('\n') }],
    structuredContent: {
      columns,
      rows,
      truncated: Boolean(truncated),
    },
    _meta: {
      ui: {
        resourceUri: RESULT_RESOURCE_URI,
      },
    },
  };
}

const TLS_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'HANDSHAKE_SSL_ERROR',
]);

/**
 * 将数据库/网络错误映射为不含敏感凭据的可操作中文提示。
 */
export function mapDatabaseError(err: unknown, parsed: ParsedDatabaseUrl, rawUrl: string): string {
  const info: ErrorInfo & { errno?: number } = errorInfo(err);
  const code = String(info.code || info.errno || '');
  const rawMsg = typeof info.message === 'string' ? info.message : String(err ?? '');
  const lower = rawMsg.toLowerCase();

  if (
    code === '28P01' ||
    code === '28000' ||
    code === 'ER_ACCESS_DENIED_ERROR' ||
    code === '1045' ||
    lower.includes('password authentication failed') ||
    lower.includes('access denied for user')
  ) {
    return '数据库身份认证失败，请检查配置中的用户名、密码及对应账号的登录权限。';
  }

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || lower.includes('getaddrinfo')) {
    return '无法解析数据库主机地址，请检查配置中的主机名和网络连接后重试。';
  }

  if (code === 'ECONNREFUSED') {
    return '数据库连接被拒绝，请确认数据库服务已启动、监听端口正确且防火墙允许访问。';
  }

  if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
    return '这个 MySQL 账号的登录方式要求加密连接，请在 URL 末尾加上 ?ssl=true 后重试。';
  }

  if (
    TLS_ERROR_CODES.has(code) ||
    lower.includes('ssl') ||
    lower.includes('tls') ||
    lower.includes('certificate') ||
    lower.includes('pg_hba.conf')
  ) {
    return '数据库 TLS/SSL 握手或证书校验失败，请根据服务端要求调整 URL 中的 sslmode（PostgreSQL）或 ssl（MySQL）参数。';
  }

  if (
    code === '57014' ||
    code === 'ETIMEDOUT' ||
    code === 'ER_QUERY_TIMEOUT' ||
    code === '3024' ||
    code === 'PROTOCOL_SEQUENCE_TIMEOUT' ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('max_execution_time')
  ) {
    return '数据库查询或连接超时（单次限制 30 秒），请缩小查询范围、添加索引或增加 LIMIT 后重试。';
  }

  if (
    code === '42501' ||
    code === 'ER_TABLEACCESS_DENIED_ERROR' ||
    code === 'ER_DBACCESS_DENIED_ERROR' ||
    code === '1142' ||
    code === '1044' ||
    lower.includes('permission denied')
  ) {
    return '当前数据库账号缺少所需查询权限，请确认已为该账号授予只读（SELECT）权限。';
  }

  if (
    code === '25006' ||
    code === 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION' ||
    code === '1792' ||
    lower.includes('read-only transaction') ||
    lower.includes('read only transaction')
  ) {
    return '当前会话运行在只读事务中，数据库已拒绝写入操作；请仅提交只读查询语句。';
  }

  if (code === '3D000' || code === 'ER_BAD_DB_ERROR' || code === '1049') {
    return '指定的数据库不存在，请检查连接地址中的数据库名称后重试。';
  }

  if (code === '42P01' || code === 'ER_NO_SUCH_TABLE' || code === '1146') {
    return '目标表不存在，请先调用 list_tables 查看可用表名与 schema。';
  }

  if (code === '42601' || code === 'ER_PARSE_ERROR' || code === '1064') {
    const clean = redactSecrets(rawMsg, parsed, rawUrl);
    return `SQL 语法错误：${clean}。请修正语句后重试。`;
  }

  const safeMsg = redactSecrets(rawMsg, parsed, rawUrl).trim();
  return safeMsg
    ? `数据库查询失败：${safeMsg}。请检查连接配置与 SQL 语句后重试。`
    : '数据库查询失败，请检查插件配置与数据库状态后重试。';
}
