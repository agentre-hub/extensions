import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runReadOnlyQuery,
  listTables,
  describeTable,
} from '../src/query.ts';
import { parseDatabaseUrl } from '../src/url.ts';
import { executePostgres } from '../src/pg.ts';
import { executeMysql } from '../src/mysql.ts';

const PG_URL = process.env.PG_TEST_URL || '';
const MYSQL_URL = process.env.MYSQL_TEST_URL || '';

test('PostgreSQL 实库测试：类型无损、Unicode、只读、超时与行数上限', { skip: !PG_URL }, async (t) => {
  await t.test('类型往返与 Unicode', async () => {
    const sql = `SELECT
      9007199254740993123::bigint AS big_val,
      12345678901234567890.123456789::numeric AS dec_val,
      DATE '2026-12-14' AS d_val,
      TIMESTAMP '2026-12-14 08:30:45' AS ts_val,
      '{"cn":"中文","n":9007199254740993123}'::jsonb AS json_val,
      decode('deadbeef', 'hex') AS bin_val,
      NULL::text AS null_val,
      '你好世界🚀'::text AS uni_val`;
    const res = await runReadOnlyQuery(PG_URL, sql, { maxRows: 20 });
    assert.equal(res.truncated, false);
    assert.equal(res.rows.length, 1);
    const [bigVal, decVal, dVal, tsVal, jsonVal, binVal, nullVal, uniVal] = res.rows[0];
    assert.equal(bigVal, '9007199254740993123');
    assert.equal(decVal, '12345678901234567890.123456789');
    assert.equal(dVal, '2026-12-14');
    assert.ok(tsVal !== null && jsonVal !== null && binVal !== null);
    assert.match(tsVal, /^2026-12-14 08:30:45/);
    assert.ok(jsonVal.includes('9007199254740993123') && jsonVal.includes('中文'));
    assert.equal(binVal.toLowerCase(), '\\xdeadbeef');
    assert.equal(nullVal, null);
    assert.equal(uniVal, '你好世界🚀');
  });

  await t.test('只读限制：拒绝 INSERT、CREATE、多语句与只读事务写操作', async () => {
    await assert.rejects(() => runReadOnlyQuery(PG_URL, 'INSERT INTO pg_class VALUES (1)'), /只读|不允许/);
    await assert.rejects(() => runReadOnlyQuery(PG_URL, 'CREATE TABLE _agentre_ro_test (id int)'), /只读|不允许/);
    await assert.rejects(() => runReadOnlyQuery(PG_URL, 'SELECT 1; SELECT 2'), /单条|多条/);
    // 验证数据库层只读事务生效：WITH 里的写入能通过首词校验，必须由 PostgreSQL 以 25006 拒绝
    await assert.rejects(
      () => runReadOnlyQuery(PG_URL, 'WITH d AS (DELETE FROM pg_class WHERE false RETURNING 1) SELECT 1'),
      /只读/,
    );
    // 验证底层扩展查询协议自身也拒绝多语句
    await assert.rejects(
      () => executePostgres(parseDatabaseUrl(PG_URL), 'SELECT 1; SELECT 2', { maxRows: 10, timeoutMs: 5000 }),
      /multiple commands/i,
    );
  });

  await t.test('超时生效', async () => {
    await assert.rejects(
      () => runReadOnlyQuery(PG_URL, 'SELECT pg_sleep(3)', { timeoutMs: 300 }),
      /超时/,
    );
  });

  await t.test('行数上限与截断标记', async () => {
    const res = await runReadOnlyQuery(PG_URL, 'SELECT generate_series(1, 50) AS n', { maxRows: 10 });
    assert.equal(res.rows.length, 10);
    assert.equal(res.truncated, true);
    assert.equal(res.rows[0][0], '1');
    assert.equal(res.rows[9][0], '10');
  });

  await t.test('listTables 与 describeTable', async () => {
    const tables = await listTables(PG_URL, { schema: 'information_schema', maxRows: 20 });
    assert.ok(tables.rows.length > 0);
    const desc = await describeTable(PG_URL, { schema: 'information_schema', table: 'tables' });
    assert.ok(desc.rows.some((r) => r[0] === 'table_name'));
  });
});

test('MySQL 实库测试：类型无损、Unicode、只读、超时与行数上限', { skip: !MYSQL_URL }, async (t) => {
  await t.test('类型往返与 Unicode', async () => {
    const sql = `SELECT
      CAST(9007199254740993123 AS UNSIGNED) AS big_val,
      CAST('12345678901234567890.123456789' AS DECIMAL(30,9)) AS dec_val,
      DATE('2026-12-14') AS d_val,
      TIMESTAMP('2026-12-14 08:30:45') AS ts_val,
      CAST('{"cn":"中文","n":123}' AS JSON) AS json_val,
      UNHEX('DEADBEEF') AS bin_val,
      NULL AS null_val,
      '你好世界🚀' AS uni_val`;
    const res = await runReadOnlyQuery(MYSQL_URL, sql, { maxRows: 20 });
    assert.equal(res.truncated, false);
    assert.equal(res.rows.length, 1);
    const [bigVal, decVal, dVal, tsVal, jsonVal, binVal, nullVal, uniVal] = res.rows[0];
    assert.equal(bigVal, '9007199254740993123');
    assert.equal(decVal, '12345678901234567890.123456789');
    assert.equal(dVal, '2026-12-14');
    assert.ok(tsVal !== null && jsonVal !== null && binVal !== null);
    assert.match(tsVal, /^2026-12-14 08:30:45/);
    assert.ok(jsonVal.includes('中文'));
    assert.equal(binVal.toLowerCase(), '\\xdeadbeef');
    assert.equal(nullVal, null);
    assert.equal(uniVal, '你好世界🚀');
  });

  await t.test('只读限制：拒绝 INSERT、CREATE、多语句与文件导出', async () => {
    await assert.rejects(() => runReadOnlyQuery(MYSQL_URL, 'INSERT INTO mysql.user VALUES ()'), /只读|不允许/);
    await assert.rejects(() => runReadOnlyQuery(MYSQL_URL, 'CREATE TABLE _agentre_ro_test (id INT)'), /只读|不允许/);
    await assert.rejects(() => runReadOnlyQuery(MYSQL_URL, 'SELECT 1; SELECT 2'), /单条|多条/);
    await assert.rejects(() => runReadOnlyQuery(MYSQL_URL, "SELECT 1 INTO OUTFILE '/tmp/no'"), /导出|不允许/);
    // 验证数据库层只读事务已激活
    const roCheck = await runReadOnlyQuery(MYSQL_URL, 'SELECT @@transaction_read_only AS ro');
    assert.equal(roCheck.rows[0][0], '1');
    // 绕过首词校验直接执行时，数据库自己也要拒绝写入与建表
    for (const sql of ["DELETE FROM mysql.user WHERE user = '__agentre_none__'", 'CREATE TABLE _agentre_ro_test (id INT)']) {
      await assert.rejects(
        () => executeMysql(parseDatabaseUrl(MYSQL_URL), sql, { maxRows: 10, timeoutMs: 5000 }),
        /READ ONLY/i,
      );
    }
    // 验证底层 multipleStatements: false 自身也拒绝多语句
    await assert.rejects(
      () => executeMysql(parseDatabaseUrl(MYSQL_URL), 'SELECT 1; SELECT 2', { maxRows: 10, timeoutMs: 5000 }),
      /syntax|error/i,
    );
  });

  await t.test('超时生效', async () => {
    await assert.rejects(
      () => runReadOnlyQuery(MYSQL_URL, 'SELECT SLEEP(3)', { timeoutMs: 300 }),
      /超时/,
    );
  });

  await t.test('行数上限与截断标记', async () => {
    const sql = `WITH RECURSIVE seq(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 50
    ) SELECT n FROM seq`;
    const res = await runReadOnlyQuery(MYSQL_URL, sql, { maxRows: 10 });
    assert.equal(res.rows.length, 10);
    assert.equal(res.truncated, true);
    assert.equal(res.rows[0][0], '1');
    assert.equal(res.rows[9][0], '10');
  });

  await t.test('listTables 与 describeTable', async () => {
    const tables = await listTables(MYSQL_URL, { schema: 'information_schema', maxRows: 20 });
    assert.ok(tables.rows.length > 0);
    const desc = await describeTable(MYSQL_URL, { schema: 'information_schema', table: 'TABLES' });
    assert.ok(desc.rows.some((r) => String(r[0]).toUpperCase() === 'TABLE_NAME'));
  });
});
