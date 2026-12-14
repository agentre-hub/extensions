import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToTelegramHtml, markdownToFeishuCard } from '../markdown.mjs';

test('markdownToTelegramHtml 转换标题、粗体、斜体、行内代码、代码块、链接与列表并转义 HTML', () => {
  const md = [
    '# 标题 <1>',
    '',
    '这是 **加粗**、*斜体*、`const x = a < b & c` 和 [文档](https://example.com/a?x=1&y=2)。',
    '',
    '- 第一项',
    '* 第二项',
    '1. 有序项',
    '',
    '```js',
    'if (a < b && c > d) console.log("ok");',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md);
  assert.match(html, /<b>标题 &lt;1&gt;<\/b>/);
  assert.match(html, /<b>加粗<\/b>/);
  assert.match(html, /<i>斜体<\/i>/);
  assert.match(html, /<code>const x = a &lt; b &amp; c<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2">文档<\/a>/);
  assert.match(html, /• 第一项/);
  assert.match(html, /• 第二项/);
  assert.match(html, /1\. 有序项/);
  assert.match(html, /<pre><code class="language-js">if \(a &lt; b &amp;&amp; c &gt; d\) console\.log\("ok"\);<\/code><\/pre>/);
});

test('markdownToTelegramHtml 将表格与 <card> 块转为可读纯文本', () => {
  const md = [
    '| 名称 | 状态 |',
    '| --- | --- |',
    '| API | 正常 |',
    '| DB | 延迟 |',
    '',
    '<card title="发布确认">',
    '  <text>准备发布 v1.2</text>',
    '  <button action="go">立即发布</button>',
    '</card>',
  ].join('\n');

  const html = markdownToTelegramHtml(md);
  assert.match(html, /名称：API/);
  assert.match(html, /状态：正常/);
  assert.match(html, /名称：DB/);
  assert.match(html, /发布确认/);
  assert.match(html, /准备发布 v1\.2/);
  assert.match(html, /立即发布/);
  assert.equal(html.includes('<card'), false);
  assert.equal(html.includes('<button'), false);
});

test('markdownToFeishuCard 将 <card> 块转为可读文本并保留常见 Markdown', () => {
  const md = [
    '## 总结',
    '**完成** 了迁移。',
    '<card title="参数">',
    '  <slider name="n" label="副本数" default="3" unit="个" />',
    '</card>',
  ].join('\n');

  const out = markdownToFeishuCard(md);
  assert.match(out, /## 总结/);
  assert.match(out, /\*\*完成\*\*/);
  assert.match(out, /参数/);
  assert.match(out, /副本数/);
  assert.equal(out.includes('<card'), false);
  assert.equal(out.includes('<slider'), false);
});
