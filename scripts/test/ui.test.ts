import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildCatalog, formatCatalog } from '../build-catalog.ts';
import { checkRepo } from '../check.ts';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function baseUI(overrides: Record<string, unknown> = {}) {
  const ui: Record<string, unknown> = {
    api: 1,
    entry: 'ui/index.html',
    claims: [{ placement: 'tag', name: 'quill' }],
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete ui[k];
    else ui[k] = v;
  }
  return ui;
}

interface UIRepoOptions {
  files?: Record<string, string>;
  skills?: string[];
  mcp?: Record<string, object>;
  catalog?: boolean;
}

async function makeUIRepo(ui: unknown, { files = {}, skills = [], mcp, catalog = true }: UIRepoOptions = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentre-ui-check-'));
  const pdir = path.join(dir, 'quill');
  await fs.mkdir(path.join(pdir, 'ui'), { recursive: true });
  const defaultFiles = {
    'ui/index.html': '<!doctype html><p>quill</p>',
    'ui/engine.js': 'export const engine = 1',
    'ui/a.css': 'p{color:red}',
  };
  for (const [rel, content] of Object.entries({ ...defaultFiles, ...files })) {
    const full = path.join(pdir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  for (const name of skills) {
    await fs.mkdir(path.join(pdir, 'skills', name), { recursive: true });
    await fs.writeFile(path.join(pdir, 'skills', name, 'SKILL.md'), `---\ndescription: ${name}\n---\n`, 'utf8');
  }
  await fs.writeFile(
    path.join(pdir, 'plugin.json'),
    JSON.stringify({ name: 'quill', version: '1.0.0', extensions: { 'com.agentrehub': { ui } } }, null, 2),
    'utf8',
  );
  if (mcp !== undefined) {
    await fs.writeFile(path.join(pdir, 'mcp.json'), JSON.stringify({ mcpServers: mcp }, null, 2), 'utf8');
  }
  await fs.writeFile(
    path.join(dir, 'index.json'),
    JSON.stringify({ plugins: [{ id: 'quill', path: 'quill' }], apps: [] }, null, 2),
    'utf8',
  );
  if (catalog) {
    const cat = await buildCatalog(dir);
    await fs.writeFile(path.join(dir, 'catalog.json'), formatCatalog(cat), 'utf8');
  } else {
    await fs.writeFile(path.join(dir, 'catalog.json'), '{"plugins":[],"apps":[]}\n', 'utf8');
  }
  return dir;
}

async function withRepo<T>(opts: UIRepoOptions & { ui: unknown }, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await makeUIRepo(opts.ui, opts);
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('buildCatalog: UI 插件带规范化后的界面清单，只供界面的插件也合法', async () => {
  const entryHtml = '<!doctype html><p>quill</p>';
  const dir = await makeUIRepo(
    {
      api: 1,
      entry: './ui/index.html',
      assets: ['ui/engine.js', './ui/a.css'],
      claims: [
        { placement: 'tag', name: 'quill-2', requiredBySkills: ['draw'] },
        { placement: 'fence', name: 'SketchLang' },
        { placement: 'sidebar', name: 7, requiredBySkills: 'later' },
      ],
      actions: ['open-link', 'message', 'message', 'expand', 'draft', 'remote-images'],
      domains: ['Tiles.Example.com', 'https://tiles.example.com:443', 'https://api.example.com:8443'],
    },
    { skills: ['draw'] },
  );
  try {
    const cat = await buildCatalog(dir);
    assert.equal(cat.plugins.length, 1);
    const p = cat.plugins[0];
    assert.equal(p.manifest?.placement, 'session');
    assert.equal(p.manifest?.servers, undefined);
    assert.deepEqual(p.manifest?.skills, ['draw']);
    assert.deepEqual(p.manifest?.ui, {
      api: 1,
      entry: { path: 'ui/index.html', sha256: sha256(entryHtml), size: Buffer.byteLength(entryHtml) },
      assets: [
        { path: 'ui/a.css', sha256: sha256('p{color:red}'), size: 12 },
        { path: 'ui/engine.js', sha256: sha256('export const engine = 1'), size: 23 },
      ],
      claims: [
        { placement: 'fence', name: 'sketchlang' },
        { placement: 'tag', name: 'quill-2' },
      ],
      actions: ['draft', 'expand', 'message', 'open-link', 'remote-images'],
      domains: ['https://api.example.com:8443', 'https://tiles.example.com'],
      unsupported_placements: ['sidebar'],
    });
    const res = await checkRepo(dir);
    assert.equal(res.ok, true, res.errors.join('\n'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('checkRepo: 接受只有界面的插件、带服务的调用动作与依赖界面的技能', async () => {
  let res = await withRepo({ ui: baseUI() }, checkRepo);
  assert.equal(res.ok, true, res.errors.join('\n'));

  res = await withRepo(
    {
      ui: baseUI({
        actions: ['call', 'message'],
        claims: [{ placement: 'tag', name: 'quill', requiredBySkills: ['draw'] }],
      }),
      skills: ['draw', 'count'],
      mcp: { main: { type: 'http', url: 'https://api.example.com/mcp' } },
    },
    checkRepo,
  );
  assert.equal(res.ok, true, res.errors.join('\n'));
});

test('checkRepo: 不认识的接管位置忽略，接口版本更高时接受新动作但仍核对文件与调用条件', async () => {
  let res = await withRepo(
    {
      ui: baseUI({
        claims: [
          { placement: 'sidebar', name: 7 },
          { placement: 'preview', extensions: ['.qll'] },
          { placement: 'tag', name: 'quill' },
        ],
      }),
    },
    checkRepo,
  );
  assert.equal(res.ok, true, res.errors.join('\n'));

  res = await withRepo({ ui: baseUI({ api: 2, actions: ['teleport', 'message'] }) }, checkRepo);
  assert.equal(res.ok, true, res.errors.join('\n'));

  res = await withRepo(
    { ui: baseUI({ api: 2, entry: 'ui/none.html' }), catalog: false },
    checkRepo,
  );
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /none\.html/);

  res = await withRepo(
    { ui: baseUI({ api: 2, actions: ['call'] }), catalog: false },
    checkRepo,
  );
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /call/);
});

test('checkRepo: 非法界面声明的每一项都按名目拒绝', async () => {
  const claim = (placement: string, name: string) => ({ placement, name });
  const claims = (items: object[]) => ({ claims: items });
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['缺少 api', { api: undefined }, /\.api/],
    ['api 小于一', { api: 0 }, /\.api/],
    ['api 非整数', { api: 1.5 }, /\.api/],
    ['api 类型错误', { api: '1' }, /\.api/],
    ['缺少入口', { entry: undefined }, /\.entry/],
    ['入口不是网页', { entry: 'ui/engine.js' }, /\.entry/],
    ['入口不存在', { entry: 'ui/none.html' }, /\.entry/],
    ['入口越出插件目录', { entry: '../index.html' }, /\.entry/],
    ['附带文件路径为空', { assets: [''] }, /\.assets\[0\]/],
    ['附带文件不存在', { assets: ['ui/a.css', 'ui/none.js'] }, /\.assets\[1\]/],
    ['附带文件是目录', { assets: ['ui'] }, /\.assets\[0\]/],
    ['附带文件是绝对路径', { assets: ['/etc/hosts'] }, /\.assets\[0\]/],
    ['附带文件重复', { assets: ['ui/a.css', 'ui/./a.css'] }, /\.assets\[1\]/],
    ['附带文件就是入口', { assets: ['ui/index.html'] }, /\.assets\[0\]/],
    ['没有接管声明', { claims: undefined }, /\.claims/],
    ['接管没有位置', claims([claim('', 'quill')]), /\.claims\[0\]\.placement/],
    ['接管没有名称', claims([claim('tag', '')]), /\.claims\[0\]\.name/],
    ['标签含大写', claims([claim('tag', 'Quill')]), /\.claims\[0\]\.name/],
    ['标签数字开头', claims([claim('tag', '2quill')]), /\.claims\[0\]\.name/],
    ['标签含下划线', claims([claim('tag', 'qu_ill')]), /\.claims\[0\]\.name/],
    ['标签超过 32 字符', claims([claim('tag', 'q'.repeat(33))]), /\.claims\[0\]\.name/],
    ['标签是标准网页标签', claims([claim('tag', 'quill'), claim('tag', 'details')]), /\.claims\[1\]\.name/],
    ['标签是可废弃网页标签', claims([claim('tag', 'multicol')]), /\.claims\[0\]\.name/],
    ['代码块名含空格', claims([claim('fence', 'sketch lang')]), /\.claims\[0\]\.name/],
    ['代码块名含反引号', claims([claim('fence', 'sk`tch')]), /\.claims\[0\]\.name/],
    ['同一个标签两次', claims([claim('tag', 'quill'), claim('tag', 'quill')]), /\.claims\[1\]\.name/],
    ['同一种代码块大小写不同', claims([claim('fence', 'sketch'), claim('fence', 'SKETCH')]), /\.claims\[1\]\.name/],
    ['不认识的动作', { actions: ['message', 'teleport'] }, /\.actions\[1\]/],
    ['通配符域名', { domains: ['ok.example.com', '*.example.com'] }, /\.domains\[1\]/],
    ['明文 http 域名', { domains: ['http://example.com'] }, /\.domains\[0\]/],
    ['不存在的技能', claims([{ ...claim('tag', 'quill'), requiredBySkills: ['draw'] }]), /\.claims\[0\]\.requiredBySkills\[0\]/],
    ['依赖的技能不是列表', claims([{ ...claim('tag', 'quill'), requiredBySkills: 'draw' }]), /\.claims\[0\]\.requiredBySkills/],
    ['没有服务却声明调用动作', { actions: ['call'] }, /\.actions/],
  ];
  for (const [name, overrides, pattern] of cases) {
    const res = await withRepo({ ui: baseUI(overrides), catalog: false }, checkRepo);
    assert.equal(res.ok, false, `${name} 应被拒绝`);
    const text = res.errors.join('\n');
    assert.match(text, pattern, `${name}: ${text}`);
    assert.match(text, /extensions\.com\.agentrehub\.ui/, `${name}: ${text}`);
  }
});

test('checkRepo: 名称与路径规范化后可用的边界写法通过', async () => {
  const longest = `q${'-2'.repeat(15)}x`;
  const res = await withRepo(
    {
      ui: {
        api: 1,
        entry: './ui/index.html',
        assets: ['ui//a.css', 'ui/../ui/engine.js'],
        claims: [
          { placement: 'tag', name: longest },
          { placement: 'tag', name: 'z' },
          { placement: 'fence', name: 'c++' },
          { placement: 'fence', name: 'table' },
        ],
        domains: ['ok.example.com', 'https://ok.example.com:443', 'api.example.com:8443'],
      },
    },
    async (dir) => {
      const res = await checkRepo(dir);
      const cat = await buildCatalog(dir);
      return { res, ui: cat.plugins[0].manifest?.ui };
    },
  );
  assert.equal(res.res.ok, true, res.res.errors.join('\n'));
  assert.deepEqual(res.ui?.assets?.map((x) => x.path), ['ui/a.css', 'ui/engine.js']);
  assert.deepEqual(res.ui?.claims?.map((x) => `${x.placement}:${x.name}`), [
    `fence:c++`, `fence:table`, `tag:${longest}`, `tag:z`,
  ]);
  assert.deepEqual(res.ui?.domains, ['https://api.example.com:8443', 'https://ok.example.com']);
});

test('checkRepo: 界面文件大小上限恰好收下、多一个字节拒绝', async () => {
  const cases: {
    name: string;
    entrySize?: number;
    assets: { name: string; size: number }[];
    ok: boolean;
    pattern?: RegExp;
  }[] = [
    { name: '入口等于上限', entrySize: 1 << 20, assets: [], ok: true },
    { name: '入口超过上限', entrySize: (1 << 20) + 1, assets: [], ok: false, pattern: /\.entry/ },
    { name: '附带文件等于上限', assets: [{ name: 'a.bin', size: 10 << 20 }], ok: true },
    { name: '附带文件超过上限', assets: [{ name: 'a.bin', size: (10 << 20) + 1 }], ok: false, pattern: /\.assets\[0\]/ },
    { name: '附带文件合计等于上限', assets: [{ name: 'a.bin', size: 10 << 20 }, { name: 'b.bin', size: 10 << 20 }], ok: true },
    { name: '附带文件合计超过上限', assets: [{ name: 'a.bin', size: 10 << 20 }, { name: 'b.bin', size: 10 << 20 }, { name: 'c.bin', size: 1 }], ok: false, pattern: /\.assets/ },
  ];
  for (const c of cases) {
    const dir = await makeUIRepo(baseUI({
      assets: c.assets.map((a) => a.name),
    }), { catalog: false });
    try {
      if (c.entrySize !== undefined) {
        const f = path.join(dir, 'quill', 'ui/index.html');
        await fs.writeFile(f, '');
        await fs.truncate(f, c.entrySize);
      }
      for (const a of c.assets) {
        const f = path.join(dir, 'quill', a.name);
        await fs.mkdir(path.dirname(f), { recursive: true });
        await fs.writeFile(f, '');
        await fs.truncate(f, a.size);
      }
      if (c.ok) {
        await fs.writeFile(path.join(dir, 'catalog.json'), formatCatalog(await buildCatalog(dir)), 'utf8');
      }
      const res = await checkRepo(dir);
      assert.equal(res.ok, c.ok, `${c.name}: ${res.errors.join('\n')}`);
      if (c.pattern) assert.match(res.errors.join('\n'), c.pattern);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});


test('checkRepo: 指向插件目录内的界面文件符号链接按其目标核对', async () => {
  const dir = await makeUIRepo(baseUI({ assets: ['linked.js'] }), {
    files: { 'linked.js': 'placeholder' },
  });
  try {
    await fs.unlink(path.join(dir, 'quill', 'linked.js'));
    await fs.symlink(path.join('ui', 'engine.js'), path.join(dir, 'quill', 'linked.js'));
    await fs.writeFile(path.join(dir, 'catalog.json'), formatCatalog(await buildCatalog(dir)), 'utf8');
    const res = await checkRepo(dir);
    assert.equal(res.ok, true, res.errors.join('\n'));
    const cat = await buildCatalog(dir);
    const asset = cat.plugins[0].manifest?.ui?.assets?.find((a) => a.path === 'linked.js');
    assert.equal(asset?.sha256, sha256('export const engine = 1'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('checkRepo: 界面文件的符号链接越出插件目录被拒', async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'agentre-ui-outside-'));
  try {
    await fs.writeFile(path.join(outside, 'secret.js'), 'secret', 'utf8');
    const dir = await makeUIRepo(baseUI({ assets: ['linked.js'] }), { catalog: false });
    try {
      await fs.symlink(path.join(outside, 'secret.js'), path.join(dir, 'quill', 'linked.js'));
      const res = await checkRepo(dir);
      assert.equal(res.ok, false);
      assert.match(res.errors.join('\n'), /符号链接|symlink|linked\.js/i);

      // 生成目录时同样不接受越界的符号链接。
      await assert.rejects(() => buildCatalog(dir), /symlink|linked\.js|越界/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('checkRepo: 插件必须提交 mcp.json 引用的构建产物', async () => {
  const dir = await makeUIRepo(baseUI(), {
    mcp: {
      main: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/dist/server.mjs'] },
    },
  });
  try {
    let res = await checkRepo(dir);
    assert.equal(res.ok, false);
    assert.match(res.errors.join('\n'), /dist\/server\.mjs/);

    await fs.mkdir(path.join(dir, 'quill', 'dist'), { recursive: true });
    await fs.writeFile(path.join(dir, 'quill', 'dist', 'server.mjs'), '// built\n', 'utf8');
    res = await checkRepo(dir);
    assert.equal(res.ok, true, res.errors.join('\n'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
