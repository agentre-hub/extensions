// 只读 SQL 语句词法校验：首词白名单、单语句限制、拦截可执行注释与文件导出。

import type { Dialect } from './url.ts';

const ALLOWED_FIRST_KEYWORDS = new Set([
  'SELECT',
  'WITH',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'EXPLAIN',
  'TABLE',
  'VALUES',
]);

interface Token {
  kind: 'word' | 'literal' | 'ident' | 'punct';
  value: string;
}

function isWordStart(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
}

function isWordPart(ch: string): boolean {
  return isWordStart(ch) || (ch >= '0' && ch <= '9');
}

function readDollarTag(sql: string, pos: number): string | null {
  const match = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(pos));
  return match ? match[0] : null;
}

function skipQuoted(sql: string, start: number, quote: string, allowBackslashEscape: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (allowBackslashEscape && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  throw new Error('SQL 语句包含未闭合的引号，请检查语法后重试');
}

function skipBlockComment(sql: string, start: number, nested: boolean): number {
  if (sql[start + 2] === '!') {
    throw new Error('不允许使用 MySQL 可执行注释（/*! ... */），请移除后重试');
  }
  let i = start + 2;
  let depth = 1;
  while (i < sql.length && depth > 0) {
    if (nested && sql[i] === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!') {
        throw new Error('不允许使用 MySQL 可执行注释（/*! ... */），请移除后重试');
      }
      depth += 1;
      i += 2;
      continue;
    }
    if (sql[i] === '*' && sql[i + 1] === '/') {
      depth -= 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  if (depth !== 0) {
    throw new Error('SQL 语句包含未闭合的块注释，请检查语法后重试');
  }
  return i;
}

/** 校验并返回单条只读 SQL（去除末尾单个分号与首尾空白）。 */
export function validateReadOnlySql(rawSql: unknown, dialect: Dialect = 'postgres'): string {
  if (typeof rawSql !== 'string' || !rawSql.trim()) {
    throw new Error('SQL 语句不能为空，请输入一条只读查询语句');
  }

  const sql = rawSql;
  const isMysql = dialect === 'mysql';
  const tokens: Token[] = [];
  let sawSemicolon = false;
  let semicolonIndex = -1;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];

    // 空白字符
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // 单行注释 --。MySQL 只有后面跟空白或结尾时才是注释，`1--1` 是算式：
    // 误当注释会漏看后面的 INTO OUTFILE
    if (ch === '-' && sql[i + 1] === '-' && (!isMysql || i + 2 >= sql.length || /\s/.test(sql[i + 2]))) {
      const nl = sql.indexOf('\n', i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }

    // MySQL # 单行注释
    if (isMysql && ch === '#') {
      const nl = sql.indexOf('\n', i + 1);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }

    // 块注释 /* ... */（PostgreSQL 支持嵌套）
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipBlockComment(sql, i, !isMysql);
      continue;
    }

    if (sawSemicolon) {
      throw new Error('仅允许执行单条只读 SQL 语句，不允许提交多条语句');
    }

    if (ch === ';') {
      sawSemicolon = true;
      semicolonIndex = i;
      i += 1;
      continue;
    }

    // PostgreSQL 扩展转义字符串 E'...'
    if (!isMysql && (ch === 'E' || ch === 'e') && sql[i + 1] === "'") {
      i = skipQuoted(sql, i + 1, "'", true);
      tokens.push({ kind: 'literal', value: '' });
      continue;
    }

    if (ch === "'") {
      i = skipQuoted(sql, i, "'", isMysql);
      tokens.push({ kind: 'literal', value: '' });
      continue;
    }

    if (ch === '"') {
      i = skipQuoted(sql, i, '"', isMysql);
      tokens.push({ kind: 'ident', value: '' });
      continue;
    }

    if (ch === '`') {
      i = skipQuoted(sql, i, '`', false);
      tokens.push({ kind: 'ident', value: '' });
      continue;
    }

    // PostgreSQL 美元引号 $tag$...$tag$
    if (!isMysql && ch === '$') {
      const tag = readDollarTag(sql, i);
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) {
          throw new Error('SQL 语句包含未闭合的美元引号，请检查语法后重试');
        }
        i = end + tag.length;
        tokens.push({ kind: 'literal', value: '' });
        continue;
      }
    }

    if (isWordStart(ch)) {
      let end = i + 1;
      while (end < sql.length && isWordPart(sql[end])) {
        end += 1;
      }
      tokens.push({ kind: 'word', value: sql.slice(i, end).toUpperCase() });
      i = end;
      continue;
    }

    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  if (tokens.length === 0) {
    throw new Error('SQL 语句不能为空，请输入一条只读查询语句');
  }

  const first = tokens[0];
  if (first.kind !== 'word' || !ALLOWED_FIRST_KEYWORDS.has(first.value)) {
    const label = first.value || first.kind;
    throw new Error(
      `仅允许只读查询语句（SELECT、WITH、SHOW、DESCRIBE、DESC、EXPLAIN、TABLE、VALUES），不允许执行 ${label}`,
    );
  }

  for (let idx = 0; idx < tokens.length - 1; idx += 1) {
    const cur = tokens[idx];
    const next = tokens[idx + 1];
    if (
      cur.kind === 'word' &&
      cur.value === 'INTO' &&
      next.kind === 'word' &&
      (next.value === 'OUTFILE' || next.value === 'DUMPFILE')
    ) {
      throw new Error('出于只读安全限制，不允许使用 INTO OUTFILE / INTO DUMPFILE 导出文件');
    }
  }

  const trimmed = (semicolonIndex >= 0 ? sql.slice(0, semicolonIndex) : sql).trim();
  return trimmed;
}
