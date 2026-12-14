// MySQL 只读事务执行器：单语句模式、流式行数截断、无损文本读取与双端超时。

import mysql from 'mysql2';
import { formatCellValue } from './format.mjs';

const { Types, Charsets } = mysql;

const MYSQL_TYPE_NAMES = {};
for (const [name, code] of Object.entries(Types || {})) {
  MYSQL_TYPE_NAMES[code] = name.toLowerCase();
}

// 数字、日期等列的字符集也标为 binary，只有这些类型才真的是字节串
const BYTE_TYPES = new Set([
  Types.STRING,
  Types.VAR_STRING,
  Types.VARCHAR,
  Types.TINY_BLOB,
  Types.MEDIUM_BLOB,
  Types.LONG_BLOB,
  Types.BLOB,
]);

function resolveMysqlTypeName(field) {
  const base = MYSQL_TYPE_NAMES[field.columnType] || `type:${field.columnType}`;
  if (field.columnType === Types.JSON) return 'json';
  if (field.characterSet === Charsets.BINARY) {
    if (base === 'var_string') return 'varbinary';
    if (base === 'string') return 'binary';
    if (base === 'blob') return 'blob';
  }
  if (base === 'newdecimal') return 'decimal';
  if (base === 'longlong') return 'bigint';
  if (base === 'var_string') return 'varchar';
  return base;
}

function buildMysqlSslOption(sslMode) {
  if (sslMode === 'verify') return { rejectUnauthorized: true, verifyIdentity: true };
  if (sslMode === 'require') return { rejectUnauthorized: false, verifyIdentity: false };
  return undefined;
}

function connectMysql(parsed, timeoutMs) {
  const config = {
    host: parsed.host,
    port: parsed.port,
    user: parsed.user || undefined,
    password: parsed.password || undefined,
    database: parsed.database || undefined,
    multipleStatements: false,
    connectTimeout: timeoutMs,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
  };
  const ssl = buildMysqlSslOption(parsed.sslMode);
  if (ssl) config.ssl = ssl;

  const conn = mysql.createConnection(config);
  // 防止截断或超时销毁连接时触发未捕获的 error 事件
  conn.on('error', () => {});

  return new Promise((resolve, reject) => {
    conn.connect((err) => {
      if (err) {
        try {
          conn.destroy();
        } catch {
          // 忽略销毁异常
        }
        reject(err);
        return;
      }
      resolve(conn);
    });
  });
}

function execSimple(conn, sql) {
  return new Promise((resolve, reject) => {
    conn.query(sql, (err, res) => (err ? reject(err) : resolve(res)));
  });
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

function streamMysqlQuery(conn, sql, values, maxRows, onDestroy) {
  return new Promise((resolve, reject) => {
    let rawFields = [];
    let columns = [];
    const rows = [];
    let colIdx = 0;
    let settled = false;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };

    const typeCast = (field) => {
      const meta = rawFields[colIdx];
      if (rawFields.length > 0) {
        colIdx = (colIdx + 1) % rawFields.length;
      }
      if (field.type === 'JSON' || meta?.columnType === Types.JSON) {
        return field.string('utf8');
      }
      if (
        field.type === 'BIT' ||
        field.type === 'GEOMETRY' ||
        (meta?.characterSet === Charsets.BINARY && BYTE_TYPES.has(meta.columnType))
      ) {
        return field.buffer();
      }
      return field.string();
    };

    const queryOpts = { sql, rowsAsArray: true, typeCast };
    if (Array.isArray(values) && values.length > 0) {
      queryOpts.values = values;
    }
    const q = conn.query(queryOpts);

    q.on('fields', (fields) => {
      rawFields = Array.isArray(fields) ? fields : [];
      colIdx = 0;
      columns = rawFields.map((f) => ({
        name: f.name,
        type: resolveMysqlTypeName(f),
      }));
    });

    q.on('result', (row) => {
      if (settled) return;
      if (!Array.isArray(row)) return;
      if (rows.length >= maxRows) {
        // 达到行数上限后立即断开连接停止流式传输，未提交只读事务由服务端自动回滚
        onDestroy();
        finish(resolve, { columns, rows, truncated: true });
        return;
      }
      rows.push(row.map((cell) => formatCellValue(cell)));
    });

    q.on('end', () => {
      finish(resolve, { columns, rows, truncated: false });
    });

    q.on('error', (err) => {
      finish(reject, err);
    });
  });
}

/**
 * 在独立连接的只读事务中流式执行单条 MySQL 语句并始终回滚与关闭。
 */
export async function executeMysql(parsed, sql, { values = [], maxRows, timeoutMs }) {
  const conn = await connectMysql(parsed, timeoutMs);
  let destroyed = false;

  const destroyConn = () => {
    if (destroyed) return;
    destroyed = true;
    try {
      conn.destroy();
    } catch {
      // 忽略销毁异常
    }
  };

  try {
    return await withTimeout(
      (async () => {
        // 会话级只读：即使语句引起隐式提交，之后的事务仍是只读
        await execSimple(conn, 'SET SESSION TRANSACTION READ ONLY');
        await execSimple(conn, 'START TRANSACTION READ ONLY');
        const safeTimeout = Math.max(1, Math.floor(timeoutMs));
        try {
          await execSimple(conn, `SET SESSION MAX_EXECUTION_TIME = ${safeTimeout}`);
        } catch {
          // MariaDB 或旧版 MySQL 不支持该会话变量时仅依赖客户端超时
        }
        return await streamMysqlQuery(conn, sql, values, maxRows, destroyConn);
      })(),
      timeoutMs,
      destroyConn,
    );
  } finally {
    if (!destroyed) {
      await execSimple(conn, 'ROLLBACK').catch(() => {});
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          destroyConn();
          resolve();
        }, 1000);
        conn.end(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    } else {
      destroyConn();
    }
  }
}
