import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createStateStore,
  toPublicState,
  BUCKET_MS,
  HISTORY_MAX_BUCKETS,
  HISTORY_MAX_AGE_MS,
} from '../src/store.ts';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'status-panel-store-test-'));
}

test('store: 固定 5 分钟桶保留完整 24 小时历史（288 桶），任意采样间隔都准确', async () => {
  const dir = await makeTempDir();
  try {
    // 对齐到 5 分钟边界，模拟每 5 秒检查一次，连续覆盖 25 小时（300 个桶）
    const baseMs = Math.floor(1_700_000_000_000 / BUCKET_MS) * BUCKET_MS;
    let nowMs = baseMs;
    const store = await createStateStore({ dataDir: dir, now: () => nowMs });
    const target = await store.addTarget({ name: 'API', url: 'https://example.com/health' });

    // 先在同一个 5 分钟桶内写入 3 次：2 次正常（100ms, 200ms），1 次异常（300ms）
    await store.recordCheck(target.id, { at: baseMs + 5_000, ok: true, status: 200, latencyMs: 100 });
    await store.recordCheck(target.id, { at: baseMs + 10_000, ok: true, status: 200, latencyMs: 200 });
    await store.recordCheck(target.id, { at: baseMs + 15_000, ok: false, status: 500, latencyMs: 300, error: 'HTTP 500' });

    assert.equal(target.history.length, 1);
    assert.deepEqual(target.history[0], {
      at: baseMs,
      up: 2,
      down: 1,
      latencyMs: 200,
    });

    // 再跨过 295 个 5 分钟桶（超过 24 小时）
    for (let i = 1; i <= 295; i++) {
      nowMs = baseMs + i * BUCKET_MS + 1_000;
      await store.recordCheck(target.id, {
        at: nowMs,
        ok: i % 4 !== 0,
        status: i % 4 !== 0 ? 200 : 503,
        latencyMs: 40,
      });
    }

    const reloaded = await createStateStore({ dataDir: dir, now: () => nowMs });
    const loaded = reloaded.getState().targets[0];
    assert.equal(loaded.history.length, HISTORY_MAX_BUCKETS);
    assert.ok(loaded.history.every((b) => typeof b.up === 'number' && typeof b.down === 'number'));
    assert.ok(loaded.history.every((b) => nowMs - b.at <= HISTORY_MAX_AGE_MS + BUCKET_MS));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('store: 旧形态历史记录不会导致启动崩溃', async () => {
  const dir = await makeTempDir();
  try {
    const nowMs = 1_700_000_000_000;
    await fs.writeFile(
      path.join(dir, 'state.json'),
      JSON.stringify({
        version: 1,
        settings: { agentName: 'ops' },
        targets: [
          {
            id: 't1',
            name: '旧数据',
            url: 'https://example.com',
            lastState: 'up',
            history: [
              { at: nowMs - 1000, ok: true, status: 200, latencyMs: 12 },
              'garbage',
            ],
          },
        ],
      }),
      'utf8',
    );
    const store = await createStateStore({ dataDir: dir, now: () => nowMs });
    assert.equal(store.getState().targets.length, 1);
    assert.deepEqual(store.getState().targets[0].history, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('store: 损坏的 state.json 会被备份为 state.json.bad-<timestamp> 并干净启动', async () => {
  const dir = await makeTempDir();
  try {
    const nowMs = 1_700_000_123_456;
    await fs.writeFile(path.join(dir, 'state.json'), '{not valid json', 'utf8');
    const store = await createStateStore({ dataDir: dir, now: () => nowMs });
    assert.deepEqual(store.getState().targets, []);
    const entries = await fs.readdir(dir);
    assert.ok(entries.includes(`state.json.bad-${nowMs}`), `应保留损坏备份，实际文件：${entries.join(', ')}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('store: persist() 单次写盘失败后队列自动恢复，后续写入正常落盘', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    // 删除目录制造一次写盘失败
    await fs.rm(dir, { recursive: true, force: true });
    await assert.rejects(() => store.addTarget({ name: '失败项', url: 'https://fail.example' }));

    // 恢复目录后，下一次写入应成功落盘
    await fs.mkdir(dir, { recursive: true });
    await store.addTarget({ name: '恢复项', url: 'https://ok.example' });
    const raw = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    const parsed = JSON.parse(raw) as { targets: { name: string }[] };
    assert.ok(parsed.targets.some((t) => t.name === '恢复项'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('store: toPublicState 访客视图仅保留 origin + pathname，剥离凭据、查询参数与 error', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    const target = await store.addTarget({
      name: '带令牌接口',
      url: 'https://admin:s3cr3t@api.example.com:8443/v1/health?token=topsecret#frag',
    });
    await store.recordCheck(target.id, {
      at: Date.now(),
      ok: false,
      status: 500,
      latencyMs: 88,
      error: '内部数据库密码错误',
    });

    const pub = toPublicState(store.getState(), { visitor: true });
    assert.equal(pub.targets[0].url, 'https://api.example.com:8443/v1/health');
    assert.ok(pub.targets[0].lastCheck);
    assert.equal(pub.targets[0].lastCheck.error, undefined);
    assert.equal(pub.settings, undefined);
    assert.equal(pub.targets[0].investigation, undefined);
    assert.doesNotMatch(JSON.stringify(pub), /s3cr3t|topsecret|内部数据库密码错误/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
