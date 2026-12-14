// PostgreSQL 只读事务执行器：扩展协议单语句、游标行数截断、无损文本读取与双端超时。

import pg from 'pg';
import { formatCellValue } from './format.mjs';

const { Client, Query } = pg;

const PG_OID_NAMES = {
  16: 'bool',
  17: 'bytea',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  26: 'oid',
  114: 'json',
  650: 'cidr',
  700: 'float4',
  701: 'float8',
  829: 'macaddr',
  869: 'inet',
  1000: 'bool[]',
  1005: 'int2[]',
  1007: 'int4[]',
  1009: 'text[]',
  1015: 'varchar[]',
  1016: 'int8[]',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1231: 'numeric[]',
  1266: 'timetz',
  1700: 'numeric',
  2950: 'uuid',
  2951: 'uuid[]',
  3802: 'jsonb',
  3807: 'jsonb[]',
};

const LOSSLESS_TYPES = {
  getTypeParser(oid, format) {
    if (format === 'binary') {
      return (buf) => buf;
    }
    if (oid === 16) {
      return (val) => (val === 't' ? 'true' : val === 'f' ? 'false' : val);
    }
    return (val) => val;
  },
};

// 扩展查询协议 + 门户单页拉取：强制服务端拒绝多语句，且最多拉取 maxRows + 1 行。
class PortalLimitedQuery extends Query {
  constructor(config) {
    super(config);
    this.truncated = false;
    this._synced = false;
  }

  handlePortalSuspended(connection) {
    this.truncated = true;
    this._synced = true;
    connection.close({ type: 'P', name: this.portal });
    connection.sync();
  }

  handleCommandComplete(msg, connection) {
    this._synced = true;
    super.handleCommandComplete(msg, connection);
  }

  handleEmptyQuery(connection) {
    this._synced = true;
    super.handleEmptyQuery(connection);
  }

  handleError(err, connection) {
    if (this.rows && !this._synced) {
      this._synced = true;
      try {
        connection.sync();
      } catch {
        // 连接已断开时忽略同步失败
      }
    }
    return super.handleError(err, connection);
  }
}

function buildPgSslOption(sslMode) {
  if (sslMode === 'disable') return false;
  if (sslMode === 'verify-full') return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

function createPgClient(parsed, sslOption, timeoutMs) {
  const client = new Client({
    host: parsed.host,
    port: parsed.port,
    user: parsed.user || undefined,
    password: parsed.password || undefined,
    database: parsed.database || undefined,
    ssl: sslOption,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    types: LOSSLESS_TYPES,
  });
  // 防止超时销毁底层 socket 时触发未捕获的 error 事件
  client.on('error', () => {});
  return client;
}

async function connectPg(parsed, timeoutMs) {
  const firstSsl = buildPgSslOption(parsed.sslMode);
  const client = createPgClient(parsed, firstSsl, timeoutMs);
  try {
    await client.connect();
    return client;
  } catch (err) {
    await client.end().catch(() => {});
    const msg = String(err?.message || '').toLowerCase();
    if (parsed.sslMode === 'prefer' && msg.includes('does not support ssl')) {
      const plain = createPgClient(parsed, false, timeoutMs);
      try {
        await plain.connect();
        return plain;
      } catch (retryErr) {
        await plain.end().catch(() => {});
        throw retryErr;
      }
    }
    throw err;
  }
}

function withTimeout(promise, timeoutMs, onTimeout) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        // 忽略清理异常
      }
      const err = new Error('Query read timeout');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * 在独立连接的只读事务中执行单条 PostgreSQL 语句并始终回滚与关闭。
 */
export async function executePostgres(parsed, sql, { values = [], maxRows, timeoutMs }) {
  const client = await connectPg(parsed, timeoutMs);
  let timedOut = false;

  const destroySocket = () => {
    timedOut = true;
    try {
      client.connection?.stream?.destroy();
    } catch {
      // 忽略销毁异常
    }
  };

  try {
    return await withTimeout(
      (async () => {
        await client.query('BEGIN READ ONLY');
        const safeTimeout = Math.max(1, Math.floor(timeoutMs));
        await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);

        const query = new PortalLimitedQuery({
          text: sql,
          values,
          queryMode: 'extended',
          rowMode: 'array',
          rows: maxRows + 1,
          types: LOSSLESS_TYPES,
        });

        // client.query(Query 实例) 立即返回实例本身；设了 query_timeout 时 pg 又会占用回调，
        // 'error' 事件不再发出，所以结果与错误都从回调取
        const result = await new Promise((resolve, reject) => {
          query.callback = (err, res) => (err ? reject(err) : resolve(res));
          client.query(query);
        });
        const rawRows = Array.isArray(result?.rows) ? result.rows : [];
        const truncated = query.truncated || rawRows.length > maxRows;
        const limited = rawRows.slice(0, maxRows);
        const columns = (result?.fields || []).map((f) => ({
          name: f.name,
          type: PG_OID_NAMES[f.dataTypeID] || `oid:${f.dataTypeID}`,
        }));
        const rows = limited.map((row) => row.map((cell) => formatCellValue(cell)));
        return { columns, rows, truncated };
      })(),
      timeoutMs,
      destroySocket,
    );
  } finally {
    if (!timedOut) {
      await client.query('ROLLBACK').catch(() => {});
    }
    await client.end().catch(() => {});
  }
}
