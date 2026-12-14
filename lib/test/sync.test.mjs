import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSync, syncAll } from '../sync.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('checkSync 在副本缺失或内容不一致时报错，同步后一致', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lib-sync-'));
  try {
    await fs.mkdir(path.join(dir, 'lib'), { recursive: true });
    await fs.writeFile(path.join(dir, 'lib/a.mjs'), 'export const x = 1;\n');

    const targets = { demo: ['a.mjs'] };
    // 缺失时检出差异
    const before = await checkSync(dir, targets);
    assert.equal(before.length, 1);

    // 同步后无差异
    await syncAll(dir, targets);
    const after = await checkSync(dir, targets);
    assert.deepEqual(after, []);

    // 篡改副本后再次检出差异
    await fs.writeFile(path.join(dir, 'demo/lib/a.mjs'), 'export const x = 2;\n');
    const drifted = await checkSync(dir, targets);
    assert.equal(drifted.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('仓库中 telegram / feishu / ntfy 的 lib 副本与根 lib/ 完全一致', async () => {
  const diffs = await checkSync(REPO_ROOT);
  assert.deepEqual(diffs, [], `发现未同步的 lib 副本，请运行 node lib/sync.mjs：${diffs.join(', ')}`);
});
