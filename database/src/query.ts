// 数据库只读查询、表列表与表结构查询编排。

import { parseDatabaseUrl, parseMaxRows, HARD_MAX_ROWS } from './url.ts';
import { validateReadOnlySql } from './guard.ts';
import {
  formatCellValue,
  formatQueryResult,
  mapDatabaseError,
  collectCappedRows,
  MAX_CELL_BYTES,
  MODEL_TABLE_MAX_ROWS,
  RESULT_RESOURCE_URI,
} from './format.ts';
import { executePostgres } from './pg.ts';
import { executeMysql } from './mysql.ts';
import type { ExecuteOptions, ResultSet } from './types.ts';
import type { ParsedDatabaseUrl } from './url.ts';

export {
  validateReadOnlySql,
  formatCellValue,
  formatQueryResult,
  mapDatabaseError,
  collectCappedRows,
  MAX_CELL_BYTES,
  MODEL_TABLE_MAX_ROWS,
  RESULT_RESOURCE_URI,
};

export const DEFAULT_TIMEOUT_MS = 30_000;

interface LimitOptions {
  /** 工具参数，未校验。 */
  maxRows?: unknown;
  configMaxRows?: number;
  timeoutMs?: number;
}

interface ListTablesOptions extends LimitOptions {
  schema?: unknown;
}

interface DescribeTableOptions {
  table?: unknown;
  schema?: unknown;
  timeoutMs?: number;
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n < 50) return DEFAULT_TIMEOUT_MS;
  return Math.min(DEFAULT_TIMEOUT_MS, Math.floor(n));
}

function resolveLimit(requested: unknown, fallback: number | undefined): number {
  const base = parseMaxRows(fallback);
  if (requested === undefined || requested === null || requested === '') {
    return base;
  }
  const num = Number(requested);
  if (!Number.isFinite(num) || num < 1) {
    return base;
  }
  return Math.min(base, HARD_MAX_ROWS, Math.floor(num));
}

async function runDialect(
  parsed: ParsedDatabaseUrl,
  rawUrl: string,
  sql: string,
  opts: ExecuteOptions,
): Promise<ResultSet> {
  try {
    if (parsed.dialect === 'postgres') {
      return await executePostgres(parsed, sql, opts);
    }
    return await executeMysql(parsed, sql, opts);
  } catch (err) {
    throw new Error(mapDatabaseError(err, parsed, rawUrl));
  }
}

/**
 * 校验并执行单条只读 SQL 查询。
 */
export async function runReadOnlyQuery(
  rawUrl: string,
  sql: unknown,
  options: LimitOptions = {},
): Promise<ResultSet> {
  const parsed = parseDatabaseUrl(rawUrl);
  const cleanSql = validateReadOnlySql(sql, parsed.dialect);
  const maxRows = resolveLimit(options.maxRows, options.configMaxRows);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  return runDialect(parsed, rawUrl, cleanSql, { values: [], maxRows, timeoutMs });
}

/**
 * 列出指定 schema 或当前数据库中的表与视图。
 */
export async function listTables(rawUrl: string, options: ListTablesOptions = {}): Promise<ResultSet> {
  const parsed = parseDatabaseUrl(rawUrl);
  const maxRows = resolveLimit(options.maxRows, options.configMaxRows);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const schema = typeof options.schema === 'string' ? options.schema.trim() : '';

  if (parsed.dialect === 'postgres') {
    const sql = schema
      ? `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
         WHERE table_schema = $1
         ORDER BY table_schema, table_name`
      : `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY table_schema, table_name`;
    return runDialect(parsed, rawUrl, sql, {
      values: schema ? [schema] : [],
      maxRows,
      timeoutMs,
    });
  }

  const sql = `SELECT table_schema, table_name, table_type, table_rows, table_comment
    FROM information_schema.tables
    WHERE table_schema = COALESCE(NULLIF(?, ''), DATABASE())
    ORDER BY table_schema, table_name`;
  return runDialect(parsed, rawUrl, sql, {
    values: [schema],
    maxRows,
    timeoutMs,
  });
}

function splitTableRef(rawTable: unknown, rawSchema: unknown): { schema: string; table: string } {
  const stripQuotes = (s: string) => s.trim().replace(/^["`]|["`]$/g, '');
  let schema = typeof rawSchema === 'string' ? stripQuotes(rawSchema) : '';
  let table = typeof rawTable === 'string' ? rawTable.trim() : '';
  if (!table) {
    throw new Error('请提供要查看的表名（table），可先调用 list_tables 获取可用表列表。');
  }
  if (!schema && table.includes('.')) {
    const dot = table.indexOf('.');
    schema = stripQuotes(table.slice(0, dot));
    table = stripQuotes(table.slice(dot + 1));
  } else {
    table = stripQuotes(table);
  }
  if (!table) {
    throw new Error('表名格式无效，请提供有效的表名（例如 users 或 public.users）。');
  }
  return { schema, table };
}

/**
 * 查询指定表的列结构与约束信息。
 */
export async function describeTable(rawUrl: string, options: DescribeTableOptions = {}): Promise<ResultSet> {
  const parsed = parseDatabaseUrl(rawUrl);
  const { schema, table } = splitTableRef(options.table, options.schema);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);

  let result: ResultSet;
  if (parsed.dialect === 'postgres') {
    const sql = `SELECT
        c.column_name,
        c.data_type,
        c.is_nullable,
        c.column_default,
        COALESCE(k.constraint_type, '') AS key_type
      FROM information_schema.columns c
      LEFT JOIN (
        SELECT tc.table_schema, tc.table_name, kcu.column_name,
               string_agg(DISTINCT tc.constraint_type, ', ') AS constraint_type
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
         AND tc.table_schema = kcu.table_schema
        WHERE tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
        GROUP BY tc.table_schema, tc.table_name, kcu.column_name
      ) k
        ON k.table_schema = c.table_schema
       AND k.table_name = c.table_name
       AND k.column_name = c.column_name
      WHERE c.table_schema = COALESCE(NULLIF($1, ''), current_schema())
        AND c.table_name = $2
      ORDER BY c.ordinal_position`;
    result = await runDialect(parsed, rawUrl, sql, {
      values: [schema, table],
      maxRows: HARD_MAX_ROWS,
      timeoutMs,
    });
  } else {
    const sql = `SELECT
        column_name,
        column_type,
        is_nullable,
        column_default,
        column_key,
        extra,
        column_comment
      FROM information_schema.columns
      WHERE table_schema = COALESCE(NULLIF(?, ''), DATABASE())
        AND table_name = ?
      ORDER BY ordinal_position`;
    result = await runDialect(parsed, rawUrl, sql, {
      values: [schema, table],
      maxRows: HARD_MAX_ROWS,
      timeoutMs,
    });
  }

  if (result.rows.length === 0) {
    const display = schema ? `${schema}.${table}` : table;
    throw new Error(`未找到表「${display}」，请先调用 list_tables 确认表名与 schema 后重试。`);
  }
  return result;
}
