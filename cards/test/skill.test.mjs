import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseReply, validateCard } from 'simple-intelligent-ui';
import { getCardCheatsheet, getCardGuide } from 'simple-intelligent-ui/prompt';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CARDS_DIR = path.resolve(__dirname, '..');
const SKILL_PATH = path.join(CARDS_DIR, 'skills/cards/SKILL.md');
const REFERENCE_PATH = path.join(CARDS_DIR, 'skills/cards/reference.md');
const MAX_SKILL_BYTES = 12 * 1024;

/**
 * 解析 Markdown 中的全部顶级代码围栏（正确处理 3 个及以上的 ` 或 ~ 嵌套围栏）。
 * @param {string} markdown
 * @returns {Array<{ lang: string, body: string, line: number }>}
 */
function extractTopLevelFences(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const fences = [];
  let active = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!active) {
      const open = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) {
        const char = open[2][0];
        const len = open[2].length;
        const info = open[3].trim();
        if (char === '`' && info.includes('`')) continue;
        const lang = (info.split(/\s+/)[0] || '').toLowerCase();
        active = { char, len, lang, body: [], line: i + 1 };
      }
    } else {
      const close = /^([ ]{0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[2][0] === active.char && close[2].length >= active.len) {
        fences.push({ lang: active.lang, body: active.body.join('\n'), line: active.line });
        active = null;
      } else {
        active.body.push(line);
      }
    }
  }
  assert.equal(active, null, `存在未闭合的代码围栏（起始行 ${active?.line}）`);
  return fences;
}

/**
 * 找出文本中所有处于 <card>…</card> 之外的 mermaid/mmd 代码围栏。
 */
function findBareDiagramFencesOutsideCard(text) {
  const parsed = parseReply(text, { streaming: false });
  const bad = [];
  for (const seg of parsed.segments) {
    if (seg.type !== 'text') continue;
    for (const fence of extractTopLevelFences(seg.text)) {
      if (fence.lang === 'mermaid' || fence.lang === 'mmd') {
        bad.push(fence);
      }
    }
  }
  return bad;
}

function assertValidExamplesAndNoBareDiagramFences(label, markdown) {
  const fences = extractTopLevelFences(markdown);
  assert.ok(fences.length > 0, `${label} 应包含示例代码围栏`);

  for (const fence of fences) {
    assert.notEqual(
      fence.lang,
      'mermaid',
      `${label} 第 ${fence.line} 行不得出现卡片外的裸 mermaid 围栏`,
    );
    assert.notEqual(
      fence.lang,
      'mmd',
      `${label} 第 ${fence.line} 行不得出现卡片外的裸 mmd 围栏`,
    );
  }

  let validatedCardCount = 0;
  let cardWithMermaidCount = 0;

  for (const fence of fences) {
    const bareOutside = findBareDiagramFencesOutsideCard(fence.body);
    assert.deepEqual(
      bareOutside,
      [],
      `${label} 第 ${fence.line} 行示例在 <card> 之外出现了裸流程图围栏`,
    );

    if (!fence.body.includes('<card')) continue;
    const parsed = parseReply(fence.body, { streaming: false });
    assert.deepEqual(
      parsed.issues,
      [],
      `${label} 第 ${fence.line} 行卡片示例解析存在 issues：${JSON.stringify(parsed.issues)}`,
    );
    const cardSegments = parsed.segments.filter((s) => s.type === 'card');
    assert.ok(cardSegments.length > 0, `${label} 第 ${fence.line} 行应解析出至少一张卡片`);

    for (const seg of cardSegments) {
      assert.equal(seg.closed, true, `${label} 第 ${fence.line} 行卡片示例必须闭合`);
      assert.equal(seg.degraded, false, `${label} 第 ${fence.line} 行卡片示例不得降级`);
      const validated = validateCard(seg.card);
      assert.equal(
        validated.ok,
        true,
        `${label} 第 ${fence.line} 行卡片示例未通过 validateCard：${validated.ok ? '' : validated.error.error}`,
      );
      validatedCardCount += 1;
      if (fence.body.includes('```mermaid')) {
        cardWithMermaidCount += 1;
      }
    }
  }

  return { validatedCardCount, cardWithMermaidCount };
}

test('skills/cards/SKILL.md 精简在 12 KiB 以内，包含速查、本地计算章节与按需阅读 reference.md 提示', () => {
  assert.ok(fs.existsSync(SKILL_PATH), '缺少生成的 skills/cards/SKILL.md');
  const rawBuf = fs.readFileSync(SKILL_PATH);
  assert.ok(
    rawBuf.length <= MAX_SKILL_BYTES,
    `skills/cards/SKILL.md 体积 ${rawBuf.length} 字节超出上限 ${MAX_SKILL_BYTES} 字节`,
  );
  const content = rawBuf.toString('utf8');

  const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fmMatch, 'SKILL.md 必须包含 YAML frontmatter');
  const frontmatter = fmMatch[1];
  assert.match(frontmatter, /^name:\s*cards$/m, 'frontmatter name 必须为 cards');
  assert.match(
    frontmatter,
    /^description:\s*"[^"]*compare options[^"]*estimate cost\/capacity\/loan\/time[^"]*Skip for one-line answers[^"]*"$/m,
    'frontmatter description 必须保留调优过的触发说明',
  );

  // 不含旧环境变量检查、旧产品内部名称或外部 mermaid 文档路径
  assert.equal(content.includes('AGENTRE_UI'), false, '不应包含旧 AGENTRE_UI 环境变量检查');
  assert.equal(content.includes('printenv'), false, '不应包含 printenv 检查');
  assert.equal(content.includes('agentre-visualize'), false, '不应包含旧技能名 agentre-visualize');
  assert.equal(content.includes('agentre-app'), false, '不应包含产品内部名 agentre-app');
  assert.equal(content.includes('references/mermaid'), false, '不应引用不存在的 references/mermaid 文件');

  // 手写核心规则
  assert.ok(content.includes('什么时候画'), '必须包含何时画卡片的说明');
  assert.ok(content.includes('不画'), '必须包含何时不画的说明');
  assert.ok(content.includes('算式'), '必须要求结论由算式从原始数据算出');
  assert.ok(content.includes('type="password"'), '必须禁用 password 字段');
  assert.ok(content.includes('不复述'), '必须要求正文不复述卡片');
  assert.ok(content.includes('mermaid'), '必须包含卡片内流程图的简短规则');
  assert.ok(content.includes('reference.md'), '必须指向同技能目录下的 reference.md');

  // 包含来自 simple-intelligent-ui/prompt 的中文速查与「本地计算与分步阅读」章节
  const cheatsheet = getCardCheatsheet('zh', { mermaid: false }).trim();
  assert.ok(content.includes(cheatsheet), 'SKILL.md 必须包含库导出的中文速查 getCardCheatsheet("zh", { mermaid: false })');
  assert.ok(content.includes('## 本地计算与分步阅读'), 'SKILL.md 必须包含从完整指南提取的「本地计算与分步阅读」章节');
  assert.ok(content.includes('单式最多 500 码元'), 'SKILL.md 必须包含「本地计算与分步阅读」正文');
});

test('skills/cards/reference.md 为构建生成的完整中文指南（不含裸 mermaid 指导）', () => {
  assert.ok(fs.existsSync(REFERENCE_PATH), '缺少生成的 skills/cards/reference.md');
  const content = fs.readFileSync(REFERENCE_PATH, 'utf8');
  const expectedGuide = getCardGuide('zh', { mermaid: false }).replace(/\r\n?/g, '\n').trim() + '\n';
  assert.equal(content, expectedGuide, 'reference.md 必须与 getCardGuide("zh", { mermaid: false }) 保持一致');
  assert.equal(/mermaid/i.test(content), false, 'reference.md 不得包含裸 mermaid 指导');
});

test('SKILL.md 与 reference.md 中的全部卡片示例均无错误通过校验，且均不含卡片外裸流程图围栏', () => {
  const skill = fs.readFileSync(SKILL_PATH, 'utf8');
  const skillCounts = assertValidExamplesAndNoBareDiagramFences('SKILL.md', skill);
  assert.ok(skillCounts.validatedCardCount >= 3, `SKILL.md 应至少包含 3 张卡片示例，实际 ${skillCounts.validatedCardCount}`);
  assert.ok(skillCounts.cardWithMermaidCount >= 1, 'SKILL.md 应至少包含 1 个 <card> 内嵌 mermaid 的示例');

  const ref = fs.readFileSync(REFERENCE_PATH, 'utf8');
  const refCounts = assertValidExamplesAndNoBareDiagramFences('reference.md', ref);
  assert.ok(refCounts.validatedCardCount >= 8, `reference.md 应至少包含 8 张卡片示例，实际 ${refCounts.validatedCardCount}`);
});

test('extractGuideSection 在目标标题缺失时抛出错误，避免静默产出不完整技能', async () => {
  const { extractGuideSection } = await import('../scripts/build.mjs');
  assert.throws(
    () => extractGuideSection('# 标题\n\n## 其他章节\n内容\n', '本地计算与分步阅读'),
    /本地计算与分步阅读/,
  );
});

test('buildSkillFiles 生成结果与已提交的 SKILL.md 和 reference.md 逐字节一致', async () => {
  const { buildSkillFiles } = await import('../scripts/build.mjs');
  const { skillMarkdown, referenceMarkdown } = await buildSkillFiles();

  assert.equal(
    Buffer.compare(fs.readFileSync(SKILL_PATH), Buffer.from(skillMarkdown, 'utf8')),
    0,
    'skills/cards/SKILL.md 已过期，请运行 pnpm run build 重新生成',
  );
  assert.equal(
    Buffer.compare(fs.readFileSync(REFERENCE_PATH), Buffer.from(referenceMarkdown, 'utf8')),
    0,
    'skills/cards/reference.md 已过期，请运行 pnpm run build 重新生成',
  );
});
