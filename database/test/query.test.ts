import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateReadOnlySql,
  formatCellValue,
  formatQueryResult,
  mapDatabaseError,
  collectCappedRows,
  MAX_CELL_BYTES,
  RESULT_RESOURCE_URI,
} from '../src/query.ts';
import { parseDatabaseUrl } from '../src/url.ts';
import type { Dialect } from '../src/url.ts';

test('validateReadOnlySql 允许合法只读语句（含注释、大小写与末尾分号）', () => {
  const allowed: [Dialect, string][] = [
    ['postgres', 'SELECT 1'],
    ['postgres', '  -- 注释\n  select * from users;  '],
    ['postgres', '/* 块注释 */ WITH cte AS (SELECT 1) SELECT * FROM cte'],
    ['postgres', '/* 外层 /* 嵌套 */ */ EXPLAIN SELECT 1'],
    ['postgres', 'SHOW server_version'],
    ['postgres', 'TABLE users'],
    ['postgres', 'VALUES (1, 2), (3, 4)'],
    ['postgres', "SELECT 'a; DROP TABLE x; INTO OUTFILE /tmp/a' AS txt"],
    ['postgres', 'SELECT $$a; DROP TABLE x$$ AS txt'],
    ['mysql', '# MySQL 注释\nSeLeCt 1;'],
    ['mysql', '-- 注释\nDESCRIBE orders'],
    ['mysql', 'DESC orders'],
    ['mysql', 'SHOW TABLES'],
    ['mysql', 'EXPLAIN SELECT * FROM orders'],
    ['mysql', "SELECT '/*!50000 DROP TABLE x */' AS literal"],
    ['mysql', 'TABLE orders'],
    ['mysql', 'VALUES ROW(1, 2)'],
  ];
  for (const [dialect, sql] of allowed) {
    const out = validateReadOnlySql(sql, dialect);
    assert.equal(typeof out, 'string');
    assert.ok(out.length > 0, `应允许: ${dialect} ${sql}`);
  }
});

test('validateReadOnlySql 拒绝写操作、DDL、多语句、可执行注释与文件导出', () => {
  const rejected: [Dialect, string][] = [
    ['postgres', ''],
    ['postgres', '   -- 仅注释'],
    ['postgres', 'INSERT INTO t VALUES (1)'],
    ['postgres', 'UPDATE t SET a = 1'],
    ['postgres', 'DELETE FROM t'],
    ['postgres', 'CREATE TABLE t (id int)'],
    ['postgres', 'DROP TABLE t'],
    ['postgres', 'ALTER TABLE t ADD COLUMN x int'],
    ['postgres', 'TRUNCATE t'],
    ['postgres', 'COPY t TO STDOUT'],
    ['postgres', 'DO $$ BEGIN PERFORM 1; END $$'],
    ['postgres', 'CALL my_proc()'],
    ['postgres', 'SET statement_timeout = 0'],
    ['postgres', 'SELECT 1; SELECT 2'],
    ['postgres', 'SELECT 1; DROP TABLE users'],
    ['postgres', '/* unclosed comment SELECT 1'],
    ['mysql', '/*!50000 DROP TABLE users */'],
    ['mysql', 'SELECT 1 /*!50000 , 2 */'],
    ['mysql', "SELECT * FROM users INTO OUTFILE '/tmp/pwn'"],
    ['mysql', "SELECT * FROM users /* 注释 */ into   dumpfile '/tmp/pwn'"],
    ['mysql', 'SET GLOBAL read_only = 0'],
    ['mysql', 'CALL dangerous()'],
    ['mysql', 'DO SLEEP(1)'],
    ['mysql', 'CREATE TABLE x (id INT)'],
    ['mysql', 'SELECT 1; SELECT 2'],
  ];
  for (const [dialect, sql] of rejected) {
    assert.throws(
      () => validateReadOnlySql(sql, dialect),
      /只读|不支持|不允许|单条|多条|导出|可执行注释|不能为空|未闭合/,
      `应拒绝: ${dialect} ${sql}`,
    );
  }
});

test('formatCellValue 无损转换常见类型并在超过 10 KB 时截断', () => {
  assert.equal(formatCellValue(null), null);
  assert.equal(formatCellValue(undefined), null);
  assert.equal(formatCellValue('900719925474099312345'), '900719925474099312345');
  assert.equal(formatCellValue(900719925474099312345n), '900719925474099312345');
  assert.equal(formatCellValue(true), 'true');
  assert.equal(formatCellValue(Buffer.from([0xde, 0xad, 0xbe, 0xef])), '\\xdeadbeef');
  assert.equal(formatCellValue({ a: 1, b: '中文' }), '{"a":1,"b":"中文"}');

  const big = '中'.repeat(5000); // 15000 UTF-8 字节 > 10 KB
  const truncated = formatCellValue(big);
  assert.ok(truncated !== null);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= MAX_CELL_BYTES);
  assert.ok(truncated.includes('截断'));
});

test('collectCappedRows 在达到上限时立即停止消费并不把全量行读入内存', async () => {
  let produced = 0;
  async function* infiniteSource() {
    while (true) {
      produced += 1;
      yield [String(produced), `row-${produced}`];
    }
  }
  const { rows, truncated } = await collectCappedRows(infiniteSource(), 5);
  assert.equal(rows.length, 5);
  assert.equal(truncated, true);
  assert.equal(produced, 6); // 仅多读 1 行用于判定截断

  async function* smallSource() {
    yield ['1', 'a'];
    yield ['2', 'b'];
  }
  const small = await collectCappedRows(smallSource(), 5);
  assert.equal(small.rows.length, 2);
  assert.equal(small.truncated, false);
});

test('formatQueryResult 限制模型文本表最多 50 行并携带结构化数据与页面 URI', () => {
  const columns = [
    { name: 'id', type: 'int8' },
    { name: 'name', type: 'text' },
  ];
  const rows = Array.from({ length: 80 }, (_, i) => [String(i + 1), i === 0 ? null : `u-${i + 1}`]);
  const res = formatQueryResult({ columns, rows, truncated: true, maxRows: 80 });

  assert.equal(res._meta.ui.resourceUri, RESULT_RESOURCE_URI);
  assert.equal(res._meta.ui.resourceUri, 'ui://database/result.html');
  assert.deepEqual(res.structuredContent.columns, columns);
  assert.equal(res.structuredContent.rows.length, 80);
  assert.equal(res.structuredContent.truncated, true);

  const text = res.content[0].text;
  assert.ok(text.includes('80'));
  assert.ok(text.includes('50'));
  assert.ok(!text.includes('u-51'));
  assert.ok(text.includes('u-50'));
  assert.ok(text.includes('NULL'));
});

test('mapDatabaseError 映射常见数据库错误且绝不泄露连接串与密码', () => {
  const rawUrl = 'postgres://dbuser:MyS3cret!Pass@secret-host.internal:5432/prod?sslmode=require';
  const parsed = parseDatabaseUrl(rawUrl);

  const cases: [object, RegExp][] = [
    [{ code: '28P01', message: `password authentication failed for ${rawUrl}` }, /认证失败|用户名|密码/],
    [{ code: 'ER_ACCESS_DENIED_ERROR', message: 'Access denied for user MyS3cret!Pass' }, /认证失败|用户名|密码/],
    [{ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND secret-host.internal' }, /解析|主机/],
    [{ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:5432' }, /拒绝|端口|运行/],
    [{ code: 'SELF_SIGNED_CERT_IN_CHAIN', message: 'self-signed certificate' }, /TLS|SSL|证书/],
    [{ message: 'The server does not support SSL connections' }, /TLS|SSL|sslmode/],
    [{ code: '57014', message: 'canceling statement due to statement timeout' }, /超时/],
    [{ message: 'Query read timeout' }, /超时/],
    [{ code: '42501', message: 'permission denied for table secrets' }, /权限/],
    [{ code: '25006', message: 'cannot execute INSERT in a read-only transaction' }, /只读/],
  ];

  for (const [err, pattern] of cases) {
    const msg = mapDatabaseError(err, parsed, rawUrl);
    assert.match(msg, pattern, `错误映射不匹配: ${msg}`);
    assert.ok(!msg.includes('MyS3cret!Pass'), `泄露了密码: ${msg}`);
    assert.ok(!msg.includes('postgres://'), `泄露了连接串: ${msg}`);
    assert.ok(!msg.includes('dbuser:'), `泄露了凭据: ${msg}`);
  }
});

test('MySQL 的 1--1 是算式不是注释，藏在后面的 INTO OUTFILE 仍被拦截', () => {
  assert.throws(
    () => validateReadOnlySql("SELECT 'x'--1 INTO OUTFILE '/tmp/a'", 'mysql'),
    /INTO OUTFILE/,
  );
  assert.equal(validateReadOnlySql('SELECT 1 -- 说明', 'mysql'), 'SELECT 1 -- 说明');
});
