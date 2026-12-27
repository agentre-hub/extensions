import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { waitFor } from '../../lib/test/support.ts';
import { RequestError } from '../src/request-error.ts';
import { createStateStore, BUCKET_MS } from '../src/store.ts';
import { createAgentController, buildDefaultPrompt } from '../src/agent.ts';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'status-panel-agent-test-'));
}

test('agent: buildDefaultPrompt 基于 5 分钟桶与 lastCheck 生成摘要', () => {
  const t0 = Math.floor(1_700_000_000_000 / BUCKET_MS) * BUCKET_MS;
  const prompt = buildDefaultPrompt({
    name: '支付网关',
    url: 'https://pay.example.com/health',
    lastState: 'down',
    lastCheck: { at: t0 + 1000, ok: false, status: 502, latencyMs: 120, error: 'HTTP 502' },
    history: [
      { at: t0 - BUCKET_MS, up: 4, down: 0, latencyMs: 30 },
      { at: t0, up: 1, down: 3, latencyMs: 95 },
    ],
  });
  assert.match(prompt, /支付网关/);
  assert.match(prompt, /HTTP 502/);
  assert.match(prompt, /62\.5%|63%/);
  assert.match(prompt, /正常 1 次.*异常 3 次|1 正常.*3 异常/);
});

test('agent: 跟随循环不因超过 20 轮而放弃，直到会话结束', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    await store.updateSettings({ agentName: 'ops' });
    const target = await store.addTarget({ name: '长任务', url: 'https://example.com' });

    let waitCalls = 0;
    const agent = createAgentController({
      store,
      waitingPollMs: 5,
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      runner: async (args) => {
        if (args[0] === 'send') {
          return { stdout: JSON.stringify({ session: 'sess-long' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'wait') {
          waitCalls += 1;
          if (waitCalls <= 25) {
            return { stdout: JSON.stringify({ status: 'running' }), stderr: '', exitCode: 5 };
          }
          return { stdout: JSON.stringify({ status: 'idle', text: '26 轮后完成' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'messages') {
          return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: '26 轮后完成' }] }), stderr: '', exitCode: 0 };
        }
        return { stdout: '{}', stderr: '', exitCode: 0 };
      },
    });

    try {
      await agent.investigate(target.id);
      await waitFor(() => store.getTarget(target.id)?.investigation?.status === 'idle');
      assert.equal(waitCalls, 26);
      assert.equal(store.getTarget(target.id)?.investigation?.lastResult, '26 轮后完成');
    } finally {
      agent.dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agent: waiting 状态下持续轮询直到用户处理完成，且重启后可恢复跟随', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    const target = await store.addTarget({ name: '待审批服务', url: 'https://example.com' });
    await store.updateInvestigation(target.id, {
      conversationId: 'sess-resume',
      agentName: 'ops',
      status: 'waiting',
      lastError: '等待人工处理',
      lastResult: '',
      messages: [],
    });

    let waitCalls = 0;
    const agent = createAgentController({
      store,
      waitingPollMs: 10,
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      runner: async (args) => {
        if (args[0] === 'wait') {
          waitCalls += 1;
          if (waitCalls <= 2) {
            return { stdout: JSON.stringify({ status: 'waiting' }), stderr: '', exitCode: 4 };
          }
          return { stdout: JSON.stringify({ status: 'idle', text: '用户已批准并完成' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'messages') {
          return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: '用户已批准并完成' }] }), stderr: '', exitCode: 0 };
        }
        return { stdout: '{}', stderr: '', exitCode: 0 };
      },
    });

    try {
      agent.resume();
      await waitFor(() => store.getTarget(target.id)?.investigation?.status === 'idle');
      assert.ok(waitCalls >= 3);
      assert.equal(store.getTarget(target.id)?.investigation?.lastError, '');
      assert.equal(store.getTarget(target.id)?.investigation?.lastResult, '用户已批准并完成');
    } finally {
      agent.dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agent: 临时 offline 错误退避重试；not_found 立即以中文错误结束', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    await store.updateSettings({ agentName: 'ops' });
    const t1 = await store.addTarget({ name: '瞬断服务', url: 'https://t1.example' });
    const t2 = await store.addTarget({ name: '失效会话', url: 'https://t2.example' });

    let t1Waits = 0;
    const agent = createAgentController({
      store,
      waitingPollMs: 5,
      initialBackoffMs: 10,
      maxBackoffMs: 30,
      runner: async (args) => {
        if (args[0] === 'send') {
          const id = args[args.length - 1].includes('瞬断服务') ? 'sess-1' : 'sess-2';
          return { stdout: JSON.stringify({ session: id }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'wait' && args[1] === 'sess-1') {
          t1Waits += 1;
          if (t1Waits <= 2) {
            return { stdout: '', stderr: 'offline: ECONNREFUSED', exitCode: 1 };
          }
          return { stdout: JSON.stringify({ status: 'idle', text: '恢复后完成' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'wait' && args[1] === 'sess-2') {
          return { stdout: '', stderr: JSON.stringify({ code: 'not_found' }), exitCode: 1 };
        }
        if (args[0] === 'messages') {
          return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: '恢复后完成' }] }), stderr: '', exitCode: 0 };
        }
        return { stdout: '{}', stderr: '', exitCode: 0 };
      },
    });

    try {
      await agent.investigate(t1.id);
      await agent.investigate(t2.id);
      await waitFor(() => store.getTarget(t1.id)?.investigation?.status === 'idle');
      await waitFor(() => store.getTarget(t2.id)?.investigation?.status === 'failed');
      assert.equal(t1Waits, 3);
      assert.match(store.getTarget(t2.id)?.investigation?.lastError ?? '', /找不到/);
    } finally {
      agent.dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agent: 并发/重复发起排查返回 409，追问失败不破坏已完成状态，dispose 后不再写 store', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    await store.updateSettings({ agentName: 'ops' });
    const target = await store.addTarget({ name: '并发测试', url: 'https://example.com' });

    let releaseSend = () => {};
    const sendGate = new Promise<void>((r) => { releaseSend = r; });
    let failFollowUp = false;

    const agent = createAgentController({
      store,
      waitingPollMs: 5,
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      runner: async (args) => {
        if (args[0] === 'send' && args.includes('--agent')) {
          await sendGate;
          return { stdout: JSON.stringify({ session: 'sess-conc' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'send' && args.includes('--session')) {
          if (failFollowUp) {
            return { stdout: '', stderr: 'busy: too many concurrent', exitCode: 1 };
          }
          return { stdout: JSON.stringify({ session: 'sess-conc' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'wait') {
          return { stdout: JSON.stringify({ status: 'idle', text: '初版排查结论' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'messages') {
          return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: '初版排查结论' }] }), stderr: '', exitCode: 0 };
        }
        return { stdout: '{}', stderr: '', exitCode: 0 };
      },
    });

    // 两个并发 investigate：第二个必须在 await 之前就被 409 拒绝
    const p1 = agent.investigate(target.id);
    await assert.rejects(
      () => agent.investigate(target.id),
      (err) => err instanceof RequestError && err.statusCode === 409 && /正在进行/.test(err.message),
    );
    releaseSend();
    await p1;
    await waitFor(() => store.getTarget(target.id)?.investigation?.status === 'idle');

    // 追问失败：返回错误，但原会话仍保持 idle 与原结果
    failFollowUp = true;
    await assert.rejects(() => agent.followUp(target.id, { text: '再查一下' }));
    const afterFail = store.getTarget(target.id)?.investigation;
    assert.equal(afterFail?.status, 'idle');
    assert.equal(afterFail?.lastResult, '初版排查结论');

    // dispose 后不再写入 store
    let writesAfterDispose = 0;
    const origUpdate = store.updateInvestigation.bind(store);
    store.updateInvestigation = async (...args) => {
      writesAfterDispose += 1;
      return origUpdate(...args);
    };
    agent.dispose();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(writesAfterDispose, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('agent: 停止失败后继续跟随会话，不会一直停在进行中', async () => {
  const dir = await makeTempDir();
  try {
    const store = await createStateStore({ dataDir: dir });
    await store.updateSettings({ agentName: 'ops' });
    const target = await store.addTarget({ name: '停止失败', url: 'https://example.com' });

    let finished = false;
    const agent = createAgentController({
      store,
      waitingPollMs: 5,
      initialBackoffMs: 5,
      maxBackoffMs: 20,
      runner: async (args) => {
        if (args[0] === 'send') {
          return { stdout: JSON.stringify({ session: 'sess-stop' }), stderr: '', exitCode: 0 };
        }
        if (args[0] === 'stop') {
          return { stdout: '', stderr: 'device is offline', exitCode: 1 };
        }
        if (args[0] === 'wait') {
          await new Promise((r) => setTimeout(r, 5));
          return finished
            ? { stdout: JSON.stringify({ status: 'idle', text: '查完了' }), stderr: '', exitCode: 0 }
            : { stdout: JSON.stringify({ status: 'running' }), stderr: '', exitCode: 5 };
        }
        return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: '查完了' }] }), stderr: '', exitCode: 0 };
      },
    });
    try {
      await agent.investigate(target.id);
      await assert.rejects(() => agent.stop(target.id), /无法连接到 Agentre/);
      finished = true;
      await waitFor(() => store.getTarget(target.id)?.investigation?.status === 'idle', 1000);
    } finally {
      agent.dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
