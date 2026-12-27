// 将 agent 的 Markdown 回答转为 Telegram HTML 或飞书卡片 Markdown，并将表格与 <card> 块降级为可读文本。

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

function parseAttr(attrStr: string, name: string): string {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = attrStr.match(re);
  return m ? (m[1] ?? m[2] ?? '') : '';
}

/**
 * 将单个 <card>...</card> 块转为可读纯文本（保留标题、字段标签、默认值与按钮文字）。
 */
function renderCardBlock(attrs: string, inner: string): string {
  const lines: string[] = [];
  const cardTitle = parseAttr(attrs, 'title');
  if (cardTitle) lines.push(`[卡片] ${cardTitle}`);

  const rawLines = String(inner || '').split('\n');
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // 提取自闭合或带属性元素的 label / title / default / unit
    const tagMatch = trimmed.match(/^<([a-zA-Z0-9_-]+)([^>]*)>([\s\S]*?)<\/\1>$/)
      || trimmed.match(/^<([a-zA-Z0-9_-]+)([^>]*)\/?>$/);
    if (tagMatch) {
      const tag = tagMatch[1].toLowerCase();
      const elAttrs = tagMatch[2] || '';
      const body = (tagMatch[3] || '').replace(/<[^>]+>/g, '').trim();
      const label = parseAttr(elAttrs, 'label') || parseAttr(elAttrs, 'title');
      const defVal = parseAttr(elAttrs, 'default') || parseAttr(elAttrs, 'value');
      const unit = parseAttr(elAttrs, 'unit');

      if (tag === 'button') {
        if (body) lines.push(`• [${body}]`);
        continue;
      }
      if (label) {
        const valPart = defVal ? `：${defVal}${unit}` : '';
        const extra = body && body !== label ? ` ${body}` : '';
        lines.push(`• ${label}${valPart}${extra}`.trim());
        continue;
      }
      if (body) {
        lines.push(body);
      }
      continue;
    }

    const stripped = trimmed.replace(/<[^>]+>/g, '').trim();
    if (stripped) lines.push(stripped);
  }

  return lines.join('\n');
}

/**
 * 将非围栏代码块中的 <card>...</card> 替换为可读文本。
 */
export function stripCardBlocks(md: string): string {
  const input = String(md ?? '');
  // 跳过围栏代码块，避免误改示例代码里的 <card>
  const parts = input.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(/<card\b([^>]*)>([\s\S]*?)<\/card>/gi, (_, attrs: string, inner: string) => renderCardBlock(attrs, inner));
    })
    .join('');
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(trimmed);
}

/**
 * 将 Markdown 表格转为逐行可读文本（跳过围栏代码块）。
 */
function tablesToReadableText(md: string): string {
  const lines = String(md ?? '').split('\n');
  const out: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      i += 2; // 跳过表头与分隔行
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      i -= 1; // 回退一行供外层循环递增

      for (const row of rows) {
        const pairs: string[] = [];
        for (let c = 0; c < Math.max(headers.length, row.length); c++) {
          const h = headers[c] || '';
          const v = row[c] || '';
          if (h && v) pairs.push(`${h}：${v}`);
          else if (v) pairs.push(v);
        }
        if (pairs.length > 0) out.push(`• ${pairs.join(' | ')}`);
      }
      continue;
    }

    out.push(line);
  }

  return out.join('\n');
}

function isSafeUrl(url: string): boolean {
  return /^(https?:\/\/|tg:\/\/|mailto:)/i.test(url);
}

/**
 * 转换单行（或普通段落文本）中的行内 Markdown 为 Telegram HTML。
 */
function renderInlineHtml(text: string): string {
  const placeholders: string[] = [];
  const hold = (html: string) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000PH${idx}\u0000`;
  };

  // 1. 先提取行内代码，避免内部字符被粗体/斜体/链接规则误解析
  let s = String(text ?? '').replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`));

  // 2. 提取链接 [label](url)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (full: string, label: string, url: string) => {
    if (!isSafeUrl(url)) return full;
    return hold(`<a href="${escapeAttr(url)}">${escapeHtml(label)}</a>`);
  });

  // 3. 转义剩余文本中的 HTML 特殊字符
  s = escapeHtml(s);

  // 4. 粗体 **text** / __text__
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[\s(（【])__([^_\n]+)__(?=$|[\s.,!?;:)）】。，！？；：])/g, '$1<b>$2</b>');

  // 5. 斜体 *text* / _text_
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<i>$2</i>');
  s = s.replace(/(^|[\s(（【])_([^_\n]+)_(?=$|[\s.,!?;:)）】。，！？；：])/g, '$1<i>$2</i>');

  // 6. 还原占位符
  return s.replace(/\u0000PH(\d+)\u0000/g, (_, idx) => placeholders[Number(idx)] ?? '');
}

/**
 * 将 Markdown 文本转换为 Telegram HTML（parse_mode: "HTML"）。
 * 支持标题、粗体、斜体、行内代码、围栏代码块、链接与列表；表格和 <card> 块转为可读文本。
 */
export function markdownToTelegramHtml(md: string): string {
  const preprocessed = tablesToReadableText(stripCardBlocks(md)).replace(/\r\n/g, '\n');
  const lines = preprocessed.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceLang = '';
  let fenceLines: string[] = [];

  for (const line of lines) {
    const fenceOpen = !inFence && line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceOpen) {
      inFence = true;
      fenceLang = fenceOpen[1] || '';
      fenceLines = [];
      continue;
    }
    if (inFence && /^\s*```\s*$/.test(line)) {
      const codeHtml = escapeHtml(fenceLines.join('\n'));
      const openTag = fenceLang
        ? `<pre><code class="language-${escapeAttr(fenceLang)}">`
        : '<pre><code>';
      out.push(`${openTag}${codeHtml}</code></pre>`);
      inFence = false;
      fenceLang = '';
      fenceLines = [];
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      continue;
    }

    // 标题 # ...
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      out.push(`<b>${renderInlineHtml(heading[1])}</b>`);
      continue;
    }

    // 无序列表 - / * / +
    const bullet = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (bullet) {
      const indent = bullet[1].length >= 2 ? '  ' : '';
      out.push(`${indent}• ${renderInlineHtml(bullet[2])}`);
      continue;
    }

    // 有序列表 1. ...
    const ordered = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
    if (ordered) {
      const indent = ordered[1].length >= 2 ? '  ' : '';
      out.push(`${indent}${ordered[2]}. ${renderInlineHtml(ordered[3])}`);
      continue;
    }

    out.push(renderInlineHtml(line));
  }

  // 未闭合的围栏代码块兜底输出
  if (inFence) {
    const codeHtml = escapeHtml(fenceLines.join('\n'));
    out.push(`<pre><code>${codeHtml}</code></pre>`);
  }

  return out.join('\n');
}

/**
 * 将 Markdown 文本预处理为适合飞书卡片 markdown 元素渲染的内容（去除 <card> 块）。
 */
export function markdownToFeishuCard(md: string): string {
  return stripCardBlocks(md).replace(/\r\n/g, '\n');
}
