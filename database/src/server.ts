// 数据库查询插件 MCP stdio 入口。

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '../../lib/mcp-stdio.ts';
import type { Resource, Tool } from '../../lib/mcp-stdio.ts';
import { parseMaxRows, HARD_MAX_ROWS } from './url.ts';
import {
  listTables,
  describeTable,
  runReadOnlyQuery,
  formatQueryResult,
  RESULT_RESOURCE_URI,
} from './query.ts';

const UI_HTML_URL = new URL('../ui/result.html', import.meta.url);
const UI_META = { ui: { resourceUri: RESULT_RESOURCE_URI } };

export function createDatabaseTools(config: { url?: string; maxRows?: string | number } = {}): Tool[] {
  const getUrl = () => config.url ?? process.env.URL ?? '';
  const getMaxRows = () => parseMaxRows(config.maxRows ?? process.env.MAX_ROWS);

  return [
    {
      name: 'list_tables',
      title: '列出数据表',
      description: '列出当前数据库（或指定 schema）中的表与视图，只读执行。',
      annotations: { readOnlyHint: true },
      _meta: UI_META,
      inputSchema: {
        type: 'object',
        properties: {
          schema: {
            type: 'string',
            description: '可选的 schema（PostgreSQL）或数据库名（MySQL）；留空使用默认范围。',
          },
          max_rows: {
            type: 'number',
            description: `可选的最大返回行数（默认取配置值，硬上限 ${HARD_MAX_ROWS}）。`,
          },
        },
      },
      async handler(args = {}) {
        const configMaxRows = getMaxRows();
        const res = await listTables(getUrl(), {
          schema: args.schema,
          maxRows: args.max_rows,
          configMaxRows,
        });
        return formatQueryResult({
          ...res,
          maxRows: Math.min(configMaxRows, Number(args.max_rows) > 0 ? Math.floor(Number(args.max_rows)) : configMaxRows),
          title: args.schema ? `Schema「${String(args.schema).trim()}」中的数据表：` : '数据表列表：',
        });
      },
    },
    {
      name: 'describe_table',
      title: '查看表结构',
      description: '查看指定数据表的列名、数据类型、是否可空、默认值及键约束，只读执行。',
      annotations: { readOnlyHint: true },
      _meta: UI_META,
      inputSchema: {
        type: 'object',
        required: ['table'],
        properties: {
          table: {
            type: 'string',
            description: '表名，支持 schema.table 格式（例如 public.users）。',
          },
          schema: {
            type: 'string',
            description: '可选的 schema 或数据库名；若 table 已带前缀则可留空。',
          },
        },
      },
      async handler(args = {}) {
        const res = await describeTable(getUrl(), {
          table: args.table,
          schema: args.schema,
        });
        const label = args.schema ? `${args.schema}.${args.table}` : String(args.table || '');
        return formatQueryResult({
          ...res,
          maxRows: HARD_MAX_ROWS,
          title: `表「${label}」的列结构：`,
        });
      },
    },
    {
      name: 'query',
      title: '执行只读 SQL 查询',
      description:
        '在只读事务中执行单条只读 SQL（支持 SELECT、WITH、SHOW、DESCRIBE、DESC、EXPLAIN、TABLE、VALUES），始终回滚并限制行数与 30 秒超时。',
      annotations: { readOnlyHint: true },
      _meta: UI_META,
      inputSchema: {
        type: 'object',
        required: ['sql'],
        properties: {
          sql: {
            type: 'string',
            description: '单条只读 SQL 查询语句。',
          },
          max_rows: {
            type: 'number',
            description: `可选的最大返回行数（默认取配置 MAX_ROWS，硬上限 ${HARD_MAX_ROWS}）。`,
          },
        },
      },
      async handler(args = {}) {
        const configMaxRows = getMaxRows();
        const effectiveMax = Math.min(
          configMaxRows,
          HARD_MAX_ROWS,
          Number.isFinite(Number(args.max_rows)) && Number(args.max_rows) >= 1
            ? Math.floor(Number(args.max_rows))
            : configMaxRows,
        );
        const res = await runReadOnlyQuery(getUrl(), args.sql, {
          maxRows: effectiveMax,
          configMaxRows,
        });
        return formatQueryResult({
          ...res,
          maxRows: effectiveMax,
        });
      },
    },
  ];
}

export function createDatabaseResources(): Resource[] {
  return [
    {
      uri: RESULT_RESOURCE_URI,
      name: '查询结果表格',
      description: '数据库只读查询结果的可排序交互表格页面',
      mimeType: 'text/html;profile=mcp-app',
      read() {
        return {
          uri: RESULT_RESOURCE_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: fs.readFileSync(UI_HTML_URL, 'utf8'),
        };
      },
    },
  ];
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return process.argv[1] === fileURLToPath(import.meta.url);
  }
}

if (isMainEntry()) {
  serve({
    name: 'database',
    version: '0.1.0',
    instructions:
      '提供 PostgreSQL 与 MySQL 的只读表浏览、表结构查看与单条只读 SQL 查询能力；所有查询均在只读事务中执行并回滚。',
    tools: createDatabaseTools(),
    resources: createDatabaseResources(),
  });
}
