import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CardSurfaceApp } from './card-page.tsx';
import { stripPasswordFields } from './card-state.ts';
import { SurfaceProtocolError, type SurfaceClient, type SurfaceState, type SurfaceValues } from './surface-client.ts';

interface RecordedCall {
  method: string;
  params: unknown;
}

function makeState(overrides: Partial<SurfaceState> = {}): SurfaceState {
  return {
    content: { claim: { placement: 'tag', name: 'card' }, text: '', complete: true },
    theme: {
      colorScheme: 'light',
      tokens: {
        foreground: '#18181a',
        'muted-foreground': '#6d6d72',
        primary: '#0969da',
        'primary-soft': '#ddf4ff',
        'field-fill': '#f4f4f2',
        'status-running': '#22a065',
        'status-waiting': '#b45309',
        'status-error': '#d92d20',
        'agent-1': '#3b82f6',
        'agent-4': '#ef4444',
        'agent-10': '#f59e0b',
        'agent-12': '#14b8a6',
        'agent-16': '#a855f7',
      },
    },
    locale: 'zh-CN',
    layout: { displayMode: 'inline', width: 520 },
    interaction: { canSend: true },
    reply: null,
    config: {},
    ...overrides,
  };
}

function createFakeHost(
  initialState: SurfaceState,
  options: {
    draft?: SurfaceValues | null;
    onSend?: (req: { text: string; values: SurfaceValues }) => Promise<void> | void;
    onExpand?: (mode: 'inline' | 'fullscreen') => Promise<{ mode: string }> | { mode: string };
    onLoadAsset?: (assetPath: string) => Promise<{ path: string; data: ArrayBuffer }>;
  } = {},
) {
  let state = initialState;
  const listeners = new Set<(next: SurfaceState, patch: Partial<SurfaceState>) => void>();
  const calls: RecordedCall[] = [];
  const sizes: number[] = [];

  const client: SurfaceClient = {
    async ready() {
      calls.push({ method: 'surface/ready', params: { protocolVersion: 1 } });
      return { protocolVersion: 1, draft: options.draft ?? null, state };
    },
    getState: () => state,
    onState(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(req) {
      calls.push({ method: 'surface/send', params: req });
      if (options.onSend) {
        await options.onSend(req);
      }
    },
    async saveDraft(values) {
      calls.push({ method: 'surface/draft', params: { values } });
    },
    async openLink(url) {
      calls.push({ method: 'ui/open-link', params: { url } });
    },
    async requestDisplayMode(mode) {
      calls.push({ method: 'ui/request-display-mode', params: { mode } });
      if (options.onExpand) return await options.onExpand(mode);
      pushState({
        layout:
          mode === 'fullscreen'
            ? { displayMode: 'fullscreen', width: 900, height: 700 }
            : { displayMode: 'inline', width: 520 },
      });
      return { mode };
    },
    async loadAsset(assetPath) {
      calls.push({ method: 'surface/asset', params: { path: assetPath } });
      if (options.onLoadAsset) {
        return await options.onLoadAsset(assetPath);
      }
      throw new SurfaceProtocolError('unknown_asset', 'unknown_asset');
    },
    reportUnrecognized() {
      calls.push({ method: 'surface/unrecognized', params: {} });
    },
    reportSize(height) {
      sizes.push(height);
      calls.push({ method: 'ui/notifications/size-changed', params: { height } });
    },
    reportError(message, phase = 'runtime') {
      calls.push({ method: 'agentre/error', params: { message, phase } });
    },
    dispose() {
      listeners.clear();
    },
  };

  function pushState(patch: Partial<SurfaceState>) {
    state = { ...state, ...patch };
    for (const fn of [...listeners]) {
      fn(state, patch);
    }
  }

  return { client, calls, sizes, pushState };
}

afterEach(() => {
  cleanup();
  document.documentElement.className = '';
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('style');
  vi.useRealTimers();
});

describe('CardSurfaceApp', () => {
  it('渲染卡片、支持流式更新，写到一半时不误报无法识别', async () => {
    const partial = '<card title="估算"><stat label="总量" value="10" />';
    const full = '<card title="估算"><stat label="总量" value="10" /><button primary submit action="ok">确认</button></card>';
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: partial, complete: false } }));

    render(<CardSurfaceApp client={host.client} />);

    await waitFor(() => expect(screen.getByText('估算')).toBeTruthy());
    expect(host.calls.some((c) => c.method === 'surface/unrecognized')).toBe(false);

    act(() => {
      host.pushState({ content: { claim: { placement: 'tag', name: 'card' }, text: full, complete: true } });
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认' })).toBeTruthy();
    });
  });

  it.each([
    [
      '提示块里还带着折叠内容',
      '<card title="上线结论"><callout tone="warning">先别放量<details summary="原因"><stat label="错误率" value="3" unit="%" /></details></callout><stat label="已放量" value="10" unit="%" /></card>',
      '已放量',
    ],
    [
      '算式与函数同名',
      '<card title="平均耗时"><slider name="a" label="甲" min="0" max="10" default="4" /><calc name="avg" value="{avg(a, 8)}" /><stat label="平均" value="{avg}" /></card>',
      '平均',
    ],
  ])('%s时整张卡片照常显示', async (_, text, shown) => {
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text, complete: true } }));
    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getAllByText(shown).length).toBeGreaterThan(0));
    expect(screen.queryByText(/没有写完整/)).toBeNull();
    expect(host.calls.some((c) => c.method === 'surface/unrecognized')).toBe(false);
  });

  it('内容无法解析为卡片时发送 surface/unrecognized，流式未结束时不误报', async () => {
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: 'plain text only', complete: false } }));
    render(<CardSurfaceApp client={host.client} />);

    await waitFor(() => expect(host.calls.some((c) => c.method === 'surface/ready')).toBe(true));
    expect(host.calls.some((c) => c.method === 'surface/unrecognized')).toBe(false);

    act(() => {
      host.pushState({ content: { claim: { placement: 'tag', name: 'card' }, text: 'plain text only', complete: true } });
    });

    await waitFor(() => expect(host.calls.some((c) => c.method === 'surface/unrecognized')).toBe(true));
  });

  it('同步宿主的明暗主题、令牌、中英文文案与窄容器宽度', async () => {
    const card = '<card title="Settings"><input name="note" label="Note" required /><button primary submit action="save">Save</button></card>';
    const host = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true },
        locale: 'en-US',
        layout: { displayMode: 'inline', width: 360 },
        theme: { colorScheme: 'dark', tokens: { primary: '#58a6ff', foreground: '#f0f6fc' } },
      }),
    );

    const { container } = render(<CardSurfaceApp client={host.client} />);

    await waitFor(() => expect(screen.getByText('Settings')).toBeTruthy());
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--primary')).toBe('#58a6ff');
    expect(container.querySelector('[data-narrow="true"]')).toBeTruthy();

    // 触发必填校验检查英文文案
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('This field is required')).toBeTruthy());

    // 切换成亮色中文
    act(() => {
      host.pushState({
        locale: 'zh-CN',
        theme: { colorScheme: 'light', tokens: { primary: '#0969da', foreground: '#18181a' } },
      });
    });

    await waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(false));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--primary')).toBe('#0969da');
  });

  it('当场计算、草稿防抖保存与隐藏时刷盘、草稿恢复', async () => {
    vi.useFakeTimers();
    const card = `<card title="费用估算">
<slider name="qty" label="数量" min="0" max="100" step="10" default="20" />
<calc name="cost" value="{qty * 3}" />
<stat label="总价" value="{cost}" unit="元" />
<button primary submit action="confirm">确认</button>
</card>`;

    const host = createFakeHost(
      makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }),
      { draft: { qty: 40 } },
    );

    render(<CardSurfaceApp client={host.client} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 从 draft 恢复 qty=40 → cost=120
    expect(screen.getByText('120')).toBeTruthy();

    // 拖动滑块到 70（index 7）→ cost=210
    const slider = screen.getByRole('slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '7' } });
    expect(screen.getByText('210')).toBeTruthy();

    // 防抖期间还未发 surface/draft
    expect(host.calls.filter((c) => c.method === 'surface/draft')).toHaveLength(0);

    // 超过防抖时间后保存草稿
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    const draftCalls = host.calls.filter((c) => c.method === 'surface/draft');
    expect(draftCalls.length).toBe(1);
    expect((draftCalls[0].params as { values: Record<string, unknown> }).values).toEqual({ qty: 70 });

    // 再次修改后立即触发 pagehide → 立刻刷盘
    fireEvent.change(slider, { target: { value: '9' } });
    expect(screen.getByText('270')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();
    });
    const afterHide = host.calls.filter((c) => c.method === 'surface/draft');
    expect(afterHide.length).toBe(2);
    expect((afterHide.at(-1)?.params as { values: Record<string, unknown> }).values).toEqual({ qty: 90 });
  });

  it('快选卡片点击即发送、宿主给 reply 定格并在撤回 reply 后恢复可编辑', async () => {
    const card = `<card title="导出格式">
<choice name="fmt" options="摘要|完整 CSV|大纲" />
</card>`;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }), {
      async onSend(req) {
        host.pushState({ reply: { values: req.values } });
      },
    });

    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByRole('radio', { name: '完整 CSV' })).toBeTruthy());

    fireEvent.click(screen.getByRole('radio', { name: '完整 CSV' }));
    await waitFor(() => expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(1));

    const sent = host.calls.find((c) => c.method === 'surface/send')?.params as {
      text: string;
      values: Record<string, unknown>;
    };
    expect(sent.text).toContain('完整 CSV');

    await waitFor(() => {
      const radio = screen.getByRole('radio', { name: '完整 CSV' }) as HTMLButtonElement;
      expect(radio.disabled).toBe(true);
    });

    // 宿主撤回定格（如用户删除回话）→ 卡片恢复可操作
    act(() => {
      host.pushState({ reply: null });
    });
    await waitFor(() => {
      const radio = screen.getByRole('radio', { name: '摘要' }) as HTMLButtonElement;
      expect(radio.disabled).toBe(false);
    });

    // 撤回后仍能再点同一项重发
    fireEvent.click(screen.getByRole('radio', { name: '完整 CSV' }));
    await waitFor(() => expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(2));
  });

  it('发送后宿主撤回 reply 时保留用户填过的内容，并重新存为草稿', async () => {
    const card = `<card title="反馈">
<input name="note" label="说明" />
<button primary submit>发送</button>
</card>`;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }), {
      async onSend(req) {
        host.pushState({ reply: { values: req.values } });
      },
    });
    render(<CardSurfaceApp client={host.client} />);
    fireEvent.change(await screen.findByLabelText('说明'), { target: { value: '写了很久的说明' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(host.calls.filter((c) => c.method === 'surface/draft').at(-1)?.params).toEqual({
        values: null,
      }),
    );

    act(() => {
      host.pushState({ reply: null });
    });
    await waitFor(() => {
      const note = screen.getByLabelText('说明') as HTMLInputElement;
      expect(note.disabled).toBe(false);
      expect(note.value).toBe('写了很久的说明');
    });
    expect(host.calls.filter((c) => c.method === 'surface/draft').at(-1)?.params).toEqual({
      values: { note: '写了很久的说明' },
    });

    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(2));
    const resent = host.calls.filter((c) => c.method === 'surface/send').at(-1)?.params as {
      text: string;
    };
    expect(resent.text).toContain('写了很久的说明');
  });

  it('打开时已定格的卡片被撤回 reply 后，用当时发出的内容恢复', async () => {
    const card = `<card title="反馈">
<input name="note" label="说明" />
<button primary submit>发送</button>
</card>`;
    const host = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true },
        reply: { values: { action: {}, values: { note: '上次发出的说明' } } },
      }),
    );
    render(<CardSurfaceApp client={host.client} />);
    expect(await screen.findByDisplayValue('上次发出的说明')).toBeTruthy();

    act(() => {
      host.pushState({ reply: null });
    });
    const note = (await screen.findByLabelText('说明')) as HTMLInputElement;
    expect(note.value).toBe('上次发出的说明');
  });

  it('stripPasswordFields 会剔除密码字段，保留普通字段', () => {
    const clean = stripPasswordFields(
      {
        schema: '2.0',
        body: {
          elements: [
            { tag: 'input', name: 'user', input_type: 'text', label: 'User' },
            { tag: 'input', name: 'secret', input_type: 'password', label: 'Secret' },
          ],
        },
      },
      { user: 'alice', secret: 'top-secret' },
    );
    expect(clean).toEqual({ user: 'alice' });
  });

  it('提交走生命周期辅助函数并发送消息，失败恢复可编辑，宿主给 reply 后定格', async () => {
    const card = `<card title="部署窗口">
<choice name="slot" label="时间" options="今晚|明早" default="今晚" required />
<button primary submit action="schedule">确认排期</button>
<button action="cancel">暂缓</button>
</card>`;

    let shouldFail = true;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }), {
      async onSend(req) {
        if (shouldFail) {
          throw new SurfaceProtocolError('send_failed', 'network down');
        }
        host.pushState({ reply: { values: req.values } });
      },
    });

    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '确认排期' })).toBeTruthy());

    // 第一次发送失败 → 保持可编辑并显示错误
    fireEvent.click(screen.getByRole('button', { name: '确认排期' }));
    await waitFor(() => expect(screen.getByText(/network down|发送失败/)).toBeTruthy());
    expect((screen.getByRole('button', { name: '确认排期' }) as HTMLButtonElement).disabled).toBe(false);

    // 第二次发送成功 → 发送文本 <= 8000，宿主回填 reply 后定格
    shouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: '确认排期' }));
    await waitFor(() => {
      const sendCalls = host.calls.filter((c) => c.method === 'surface/send');
      expect(sendCalls.length).toBe(2);
    });

    const sent = host.calls.filter((c) => c.method === 'surface/send')[1].params as {
      text: string;
      values: Record<string, unknown>;
    };
    expect(sent.text.length).toBeGreaterThan(0);
    expect(sent.text.length).toBeLessThanOrEqual(8000);
    expect(sent.text).toContain('部署窗口');
    expect(sent.text).toContain('确认排期');

    // 定格后按钮不可再操作
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: '确认排期' }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
  });

  it('发送超长内容时自动截断至 8000 字符以内', async () => {
    const card = `<card title="长输入">
<input name="body" label="正文" type="multiline" />
<button primary submit action="send">提交</button>
</card>`;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }));
    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeTruthy());

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '啊'.repeat(9000) } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));

    await waitFor(() => expect(host.calls.some((c) => c.method === 'surface/send')).toBe(true));
    const sent = host.calls.find((c) => c.method === 'surface/send')?.params as { text: string };
    expect(sent.text.length).toBeLessThanOrEqual(8000);
  });

  it('宿主禁止发送时按钮禁用并显示宿主原因，但字段与当场计算仍可用', async () => {
    const card = `<card title="只读计算">
<slider name="n" label="份数" min="1" max="10" step="1" default="2" />
<calc name="total_amount" value="{n * 5}" />
<stat label="合计" value="{total_amount}" />
<button primary submit action="go">发送</button>
</card>`;
    const host = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true },
        interaction: { canSend: false, reason: '设备当前离线，无法发送消息' },
      }),
    );

    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByText('设备当前离线，无法发送消息')).toBeTruthy());

    const submitBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // 滑块和计算仍然工作
    const slider = screen.getByRole('slider') as HTMLInputElement;
    expect(slider.disabled).toBe(false);
    fireEvent.change(slider, { target: { value: '5' } }); // value 6 → sum 30
    expect(screen.getByText('30')).toBeTruthy();
  });

  it('按钮链接与 Markdown 链接均经 open-link 请求宿主打开', async () => {
    const card = `<card title="文档">
查看 [参考手册](https://example.com/guide) 了解更多。
<button ghost url="https://example.com/docs">打开官网</button>
</card>`;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }));

    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '打开官网' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '打开官网' }));
    fireEvent.click(screen.getByRole('link', { name: '参考手册' }));

    const linkCalls = host.calls.filter((c) => c.method === 'ui/open-link');
    expect(linkCalls.map((c) => (c.params as { url: string }).url)).toEqual([
      'https://example.com/docs',
      'https://example.com/guide',
    ]);
  });

  it('外部图片需点击后才加载，图片查看器使用 expand 并在宿主收起时同步关闭', async () => {
    const card = `<card title="图集">
![山峰](https://example.com/a.jpg)
![湖泊](https://example.com/b.jpg)
</card>`;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }));

    const { container } = render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByText('图集')).toBeTruthy());

    // imagePolicy="click"：点击前不渲染 <img>
    expect(container.querySelectorAll('img')).toHaveLength(0);
    const gateButtons = screen.getAllByRole('button', { name: /加载图片/ });
    expect(gateButtons.length).toBeGreaterThan(0);

    // 点击门禁按钮后才出现 <img>
    fireEvent.click(gateButtons[0]);
    await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(1));

    // 点击已加载图片的预览按钮 → 调用 expand
    const previewBtn = container.querySelector('button.hc-preview') as HTMLButtonElement;
    expect(previewBtn).toBeTruthy();
    fireEvent.click(previewBtn);

    await waitFor(() =>
      expect(
        host.calls.some(
          (c) =>
            c.method === 'ui/request-display-mode' &&
            (c.params as { mode: string }).mode === 'fullscreen',
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());

    // 宿主收起回 inline 时查看器同步关闭
    act(() => {
      host.pushState({ layout: { displayMode: 'inline', width: 520 } });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('遵守 prefers-reduced-motion 且写断的卡片显示提示与重画按钮，不自动发送', async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
    }));

    try {
      const brokenCard = '<card title="未写完"><input name="a" label="字段"';
      const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: brokenCard, complete: true } }));
      const { container } = render(<CardSurfaceApp client={host.client} />);

      await waitFor(() => expect(screen.getByText('未写完')).toBeTruthy());
      expect(container.querySelector('[data-reduced-motion="true"]')).toBeTruthy();
      expect(screen.getByRole('button', { name: '让 agent 重画' })).toBeTruthy();
      expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(0);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('不含 mermaid 代码块的卡片绝不请求附带运行时文件（含普通代码块时同样不请求）', async () => {
    const card = `<card title="普通代码卡片">
\`\`\`ts
const x = 1 + 2;
\`\`\`
<stat label="耗时" value="12" unit="ms" />
</card>`;
    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }));

    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByText('普通代码卡片')).toBeTruthy());
    // 等一小轮微任务确认无延迟触发的资产请求
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(host.calls.filter((c) => c.method === 'surface/asset')).toHaveLength(0);
  });

  it('包含 mermaid 代码块的卡片按需请求运行时：加载中显示库骨架，加载失败显示源码降级且其余控件继续可用', async () => {
    const card = `<card title="含图卡片">
\`\`\`mermaid
flowchart TD
  Start --> Finish
\`\`\`
<slider name="qty" label="份数" min="1" max="10" step="1" default="2" />
<calc name="total_val" value="{qty * 10}" />
<stat label="总计" value="{total_val}" />
<button primary submit action="ok">确认</button>
</card>`;

    let rejectAsset!: (err: Error) => void;
    const assetPromise = new Promise<{ path: string; data: ArrayBuffer }>((_resolve, reject) => {
      rejectAsset = reject;
    });

    const host = createFakeHost(makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: card, complete: true } }), {
      onLoadAsset: () => assetPromise,
    });

    const { container } = render(<CardSurfaceApp client={host.client} />);

    // 加载期间：请求了附带文件 ui/mermaid.min.js，且展示库自带骨架占位
    await waitFor(() => {
      const assetCalls = host.calls.filter((c) => c.method === 'surface/asset');
      expect(assetCalls).toHaveLength(1);
      expect((assetCalls[0].params as { path: string }).path).toBe('ui/mermaid.min.js');
    });
    expect(container.querySelector('.siu-mmd-placeholder')).toBeTruthy();

    // 模拟附带文件加载失败 → 展示库的失败降级与源码，且卡片其余部分（滑块/计算/提交）正常工作
    await act(async () => {
      rejectAsset(new SurfaceProtocolError('asset_unavailable', 'offline'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(container.querySelector('.siu-mmd-failed')).toBeTruthy();
      expect(container.querySelector('.siu-mmd-src')?.textContent).toContain('Start --> Finish');
    });

    const slider = screen.getByRole('slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '4' } }); // qty=5 → total_val=50
    expect(screen.getByText('50')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(1));
  });

  it('坏卡（无任何可用控件时）点击「让 agent 重画」经普通发送路径发一条自然语言消息，原内容保留且定格后隐藏按钮', async () => {
    const brokenDisplayCard = '<card title="月度对账"><stat label="支出" value="100"';
    const host = createFakeHost(
      makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: brokenDisplayCard, complete: true }, locale: 'zh-CN' }),
      {
        async onSend(req) {
          host.pushState({ reply: { values: req.values } });
        },
      },
    );

    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(screen.getByText('月度对账')).toBeTruthy());

    // 未点击前不自动发送
    expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(0);
    const redrawBtn = screen.getByRole('button', { name: '让 agent 重画' });
    fireEvent.click(redrawBtn);

    await waitFor(() => expect(host.calls.filter((c) => c.method === 'surface/send')).toHaveLength(1));
    const sent = host.calls.find((c) => c.method === 'surface/send')?.params as {
      text: string;
      values: Record<string, unknown>;
    };
    expect(sent.text).toContain('月度对账');
    expect(sent.text).not.toContain('<card');
    expect(sent.text).not.toContain('<stat');
    expect(sent.text.length).toBeLessThan(120);

    // 原有内容保留，按钮消失
    expect(screen.getByText('月度对账')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: '让 agent 重画' })).toBeNull());
  });

  it('坏卡无标题、英文文案、流式/禁止发送/已有回复隐藏按钮，以及发送失败可重试', async () => {
    // 1. 流式未完成时不显示提示与按钮
    const untitledBroken = '<card><stat label="A" value="1"';
    const host = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: untitledBroken, complete: false },
        locale: 'en-US',
        interaction: { canSend: true },
      }),
    );
    render(<CardSurfaceApp client={host.client} />);
    await waitFor(() => expect(host.calls.some((c) => c.method === 'surface/ready')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Ask the agent to redraw' })).toBeNull();

    // 2. 完成后但 canSend=false 不显示按钮
    act(() => {
      host.pushState({
        content: { claim: { placement: 'tag', name: 'card' }, text: untitledBroken, complete: true },
        interaction: { canSend: false, reason: 'Offline' },
      });
    });
    await waitFor(() => expect(screen.getByText(/incomplete/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Ask the agent to redraw' })).toBeNull();

    // 3. 恢复可发送后出现英文按钮；先失败一次再重试成功
    let failOnce = true;
    const host2 = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: untitledBroken, complete: true },
        locale: 'en-US',
      }),
      {
        async onSend() {
          if (failOnce) {
            failOnce = false;
            throw new SurfaceProtocolError('send_failed', 'temporary error');
          }
        },
      },
    );
    cleanup();
    render(<CardSurfaceApp client={host2.client} />);
    const enBtn = await screen.findByRole('button', { name: 'Ask the agent to redraw' });
    fireEvent.click(enBtn);

    await waitFor(() => expect(screen.getByText(/temporary error|Could not send/)).toBeTruthy());
    expect((screen.getByRole('button', { name: 'Ask the agent to redraw' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Ask the agent to redraw' }));
    await waitFor(() => expect(host2.calls.filter((c) => c.method === 'surface/send')).toHaveLength(2));
    const sent = host2.calls.filter((c) => c.method === 'surface/send')[1].params as { text: string };
    expect(sent.text).toMatch(/redraw/i);
    expect(sent.text).not.toContain('<card');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Ask the agent to redraw' })).toBeNull());

    // 4. 闭合但降级（如交互解析异常 interactionBroken）的卡片同样出现重画按钮；已有 reply 时隐藏按钮
    cleanup();
    const brokenInteractionCard =
      '<card title="坏交互"><slider name="s" min="10" max="5" /><button primary submit>提交</button></card>';
    const degradedHost = createFakeHost(
      makeState({ content: { claim: { placement: 'tag', name: 'card' }, text: brokenInteractionCard, complete: true }, locale: 'zh-CN' }),
    );
    render(<CardSurfaceApp client={degradedHost.client} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '让 agent 重画' })).toBeTruthy());

    cleanup();
    const repliedHost = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: brokenInteractionCard, complete: true },
        locale: 'zh-CN',
        reply: { values: { action: { kind: 'redraw' } } },
      }),
    );
    render(<CardSurfaceApp client={repliedHost.client} />);
    await waitFor(() => expect(screen.getByText('坏交互')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '让 agent 重画' })).toBeNull();

    // 5. 正常卡片不显示坏卡提示与按钮
    cleanup();
    const goodHost = createFakeHost(
      makeState({
        content: { claim: { placement: 'tag', name: 'card' }, text: '<card title="正常"><stat label="值" value="1" /></card>', complete: true },
      }),
    );
    render(<CardSurfaceApp client={goodHost.client} />);
    await waitFor(() => expect(screen.getByText('正常')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /重画|redraw/i })).toBeNull();
  });
});
