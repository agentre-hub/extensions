import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDatabaseUrl,
  parseMaxRows,
  redactSecrets,
  DEFAULT_MAX_ROWS,
  HARD_MAX_ROWS,
} from '../src/url.ts';

test('parseDatabaseUrl 解析 PostgreSQL 连接串与各种 sslmode', () => {
  const pg1 = parseDatabaseUrl('postgres://alice:s3cr%40t@db.example.com:5433/app_db');
  assert.equal(pg1.dialect, 'postgres');
  assert.equal(pg1.host, 'db.example.com');
  assert.equal(pg1.port, 5433);
  assert.equal(pg1.user, 'alice');
  assert.equal(pg1.password, 's3cr@t');
  assert.equal(pg1.database, 'app_db');
  assert.equal(pg1.sslMode, 'prefer');

  const pg2 = parseDatabaseUrl('postgresql://u:p@127.0.0.1/mydb?sslmode=disable');
  assert.equal(pg2.dialect, 'postgres');
  assert.equal(pg2.port, 5432);
  assert.equal(pg2.sslMode, 'disable');

  const pg3 = parseDatabaseUrl('postgres://u:p@host/mydb?sslmode=require');
  assert.equal(pg3.sslMode, 'require');

  const pg4 = parseDatabaseUrl('postgres://u:p@host/mydb?sslmode=verify-full');
  assert.equal(pg4.sslMode, 'verify-full');
});

test('parseDatabaseUrl 解析 MySQL 连接串与 ssl 参数', () => {
  const m1 = parseDatabaseUrl('mysql://root:pass%231@127.0.0.1/shop');
  assert.equal(m1.dialect, 'mysql');
  assert.equal(m1.host, '127.0.0.1');
  assert.equal(m1.port, 3306);
  assert.equal(m1.user, 'root');
  assert.equal(m1.password, 'pass#1');
  assert.equal(m1.database, 'shop');
  assert.equal(m1.sslMode, 'disable');

  const m2 = parseDatabaseUrl('mysql://root:p@host:3307/shop?ssl=true');
  assert.equal(m2.port, 3307);
  assert.equal(m2.sslMode, 'require');

  const m3 = parseDatabaseUrl('mysql://root:p@host/shop?ssl=verify');
  assert.equal(m3.sslMode, 'verify');

  const m4 = parseDatabaseUrl('mysql://root:p@host/shop?ssl=false');
  assert.equal(m4.sslMode, 'disable');
});

test('parseDatabaseUrl 拒绝非法配置且错误不泄露密码或完整地址', () => {
  const secret = 'SuperSecretPass987!';
  const cases = [
    '',
    `sqlite:///${secret}.db`,
    `postgres://user:${secret}@/mydb`,
    `postgres://user:${secret}@host/mydb?sslmode=bogus`,
    `mysql://user:${secret}@host/mydb?ssl=bogus`,
    `not-a-url-${secret}`,
  ];
  for (const raw of cases) {
    assert.throws(
      () => parseDatabaseUrl(raw),
      (err: Error) => {
        assert.equal(typeof err.message, 'string');
        assert.ok(!err.message.includes(secret), `错误信息泄露了密钥: ${err.message}`);
        assert.ok(!err.message.includes('user:'), `错误信息泄露了凭据: ${err.message}`);
        return true;
      },
    );
  }
});

test('parseMaxRows 遵守默认值 200 与硬上限 2000', () => {
  assert.equal(DEFAULT_MAX_ROWS, 200);
  assert.equal(HARD_MAX_ROWS, 2000);
  assert.equal(parseMaxRows(undefined), 200);
  assert.equal(parseMaxRows(''), 200);
  assert.equal(parseMaxRows('50'), 50);
  assert.equal(parseMaxRows(5000), 2000);
  assert.equal(parseMaxRows('99999'), 2000);
  assert.equal(parseMaxRows('0'), 200);
  assert.equal(parseMaxRows('-10'), 200);
  assert.equal(parseMaxRows('abc'), 200);
});

test('redactSecrets 清除 URL、密码及凭据片段', () => {
  const raw = 'postgres://admin:Top%21Secret@db.internal:5432/prod?sslmode=require';
  const parsed = parseDatabaseUrl(raw);
  const input = `connect failed for ${raw} with Top!Secret and Top%21Secret user admin:Top!Secret@db.internal`;
  const cleaned = redactSecrets(input, parsed, raw);
  assert.ok(!cleaned.includes('Top!Secret'));
  assert.ok(!cleaned.includes('Top%21Secret'));
  assert.ok(!cleaned.includes('postgres://'));
  assert.ok(!cleaned.includes('admin:'));
});
