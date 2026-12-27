import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgrctl, AgrctlError } from '../agrctl.ts';

async function setupFakeAgrctl() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-agrctl-'));
  const logFile = path.join(dir, 'calls.jsonl');
  const binPath = path.join(dir, 'agrctl');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const mode = process.env.FAKE_AGRCTL_MODE || 'ok';
if (mode === 'not_bound') {
  process.stderr.write('not bound: external account not linked\\n');
  process.exit(3);
}
if (mode === 'not_allowed_json') {
  process.stderr.write(JSON.stringify({ code: 'not_allowed', error: 'operation not allowed' }) + '\\n');
  process.exit(1);
}
if (mode === 'agent_not_allowed_json') {
  process.stderr.write(JSON.stringify({ code: 'agent_not_allowed', error: 'agent not allowed' }) + '\\n');
  process.exit(1);
}
if (mode === 'busy_json') {
  process.stderr.write(JSON.stringify({ code: 'busy', error: 'too many concurrent sessions' }) + '\\n');
  process.exit(1);
}
if (mode === 'offline_text') {
  process.stderr.write('device laptop is offline\\n');
  process.exit(1);
}
if (mode === 'already_handled') {
  process.stderr.write('approval already handled\\n');
  process.exit(1);
}
if (mode === 'bad_code') {
  process.stderr.write('invalid or expired bind code\\n');
  process.exit(1);
}
if (args[0] === 'send' && args.includes('--agent')) {
  process.stdout.write(JSON.stringify({ conversationId: 'conv-new-1' }) + '\\n');
} else if (args[0] === 'send') {
  process.stdout.write(JSON.stringify({ conversationId: 'conv-1', status: 'queued' }) + '\\n');
} else if (args[0] === 'pending') {
  process.stdout.write(JSON.stringify([{ requestId: 'req-1', type: 'approval' }]) + '\\n');
} else if (args[0] === 'bind') {
  process.stdout.write(JSON.stringify({ state: 'claimed' }) + '\\n');
} else if (args[0] === 'answer') {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
} else if (args[0] === 'stop') {
  process.stdout.write(JSON.stringify({ stopped: true, running: true, droppedSteers: 0 }) + '\\n');
}
`;
  await fs.writeFile(binPath, script, { mode: 0o755 });
  return {
    dir,
    logFile,
    env: (extra: NodeJS.ProcessEnv = {}) => ({
      ...process.env,
      PATH: `${dir}:${process.env.PATH || ''}`,
      ...extra,
    }),
    async readCalls() {
      const raw = await fs.readFile(logFile, 'utf8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
    },
    async cleanup() {
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test('agrctl 包装 bind / sendNew / sendSession / pending / answer 并传递精确参数', async () => {
  const fake = await setupFakeAgrctl();
  try {
    const ctl = createAgrctl({ env: fake.env() });

    await ctl.bind({ code: '123456', as: 'tg:42', name: '张三' });
    const created = await ctl.sendNew({ agent: 'codex', as: 'tg:42', text: '-hello world' });
    assert.equal(created.conversationId, 'conv-new-1');

    await ctl.sendSession({ session: 'conv-1', as: 'tg:42', text: '继续', steer: true });
    const pending = await ctl.pending({ session: 'conv-1', as: 'tg:42' });
    assert.ok(Array.isArray(pending));
    assert.equal(pending[0].requestId, 'req-1');

    await ctl.answer({ session: 'conv-1', requestId: 'req-1', as: 'tg:42', allow: true });
    await ctl.answer({ session: 'conv-1', requestId: 'req-2', as: 'tg:42', deny: true });
    await ctl.answer({ session: 'conv-1', requestId: 'req-3', as: 'tg:42', text: '选项A' });
    const stopped = await ctl.stop({ session: 'conv-1', as: 'tg:42' });
    assert.equal(stopped.stopped, true);

    const calls = await fake.readCalls();
    assert.deepEqual(calls[0], ['bind', '--code', '123456', '--as', 'tg:42', '--name', '张三']);
    assert.deepEqual(calls[1], ['send', '--agent', 'codex', '--as', 'tg:42', '-o', 'json', '--', '-hello world']);
    assert.deepEqual(calls[2], ['send', '--session', 'conv-1', '--as', 'tg:42', '--steer', '-o', 'json', '--', '继续']);
    assert.deepEqual(calls[3], ['pending', '--session', 'conv-1', '--as', 'tg:42', '-o', 'json']);
    assert.deepEqual(calls[4], ['answer', 'conv-1', 'req-1', '--allow', '--as', 'tg:42']);
    assert.deepEqual(calls[5], ['answer', 'conv-1', 'req-2', '--deny', '--as', 'tg:42']);
    assert.deepEqual(calls[6], ['answer', 'conv-1', 'req-3', '--text', '选项A', '--as', 'tg:42']);
    assert.deepEqual(calls[7], ['stop', 'conv-1', '--as', 'tg:42', '-o', 'json']);
  } finally {
    await fake.cleanup();
  }
});

test('agrctl 识别退出码与 JSON 错误码（not_bound/not_allowed/agent_not_allowed/busy/offline/already_handled）', async () => {
  const fake = await setupFakeAgrctl();
  try {
    const ctlUnbound = createAgrctl({ env: fake.env({ FAKE_AGRCTL_MODE: 'not_bound' }) });
    await assert.rejects(
      () => ctlUnbound.sendSession({ session: 'conv-1', as: 'tg:99', text: 'hi' }),
      (err) => err instanceof AgrctlError && err.exitCode === 3 && err.notBound === true && err.code === 'not_bound',
    );

    const ctlNotAllowed = createAgrctl({ env: fake.env({ FAKE_AGRCTL_MODE: 'not_allowed_json' }) });
    await assert.rejects(
      () => ctlNotAllowed.sendNew({ agent: 'a1', as: 'tg:99', text: 'hi' }),
      (err) => err instanceof AgrctlError && err.code === 'not_allowed',
    );

    const ctlAgentDenied = createAgrctl({ env: fake.env({ FAKE_AGRCTL_MODE: 'agent_not_allowed_json' }) });
    await assert.rejects(
      () => ctlAgentDenied.sendNew({ agent: 'a1', as: 'tg:99', text: 'hi' }),
      (err) => err instanceof AgrctlError && err.code === 'agent_not_allowed',
    );

    const ctlBusy = createAgrctl({ env: fake.env({ FAKE_AGRCTL_MODE: 'busy_json' }) });
    await assert.rejects(
      () => ctlBusy.sendNew({ agent: 'a1', as: 'tg:99', text: 'hi' }),
      (err) => err instanceof AgrctlError && err.code === 'busy',
    );

    const ctlOffline = createAgrctl({ env: fake.env({ FAKE_AGRCTL_MODE: 'offline_text' }) });
    await assert.rejects(
      () => ctlOffline.sendSession({ session: 'conv-1', as: 'tg:99', text: 'hi' }),
      (err) => err instanceof AgrctlError && err.code === 'offline',
    );

    const ctlHandled = createAgrctl({ env: fake.env({ FAKE_AGRCTL_MODE: 'already_handled' }) });
    await assert.rejects(
      () => ctlHandled.answer({ session: 'conv-1', requestId: 'req-1', as: 'tg:99', allow: true }),
      (err) => err instanceof AgrctlError && err.alreadyHandled === true && err.code === 'already_handled',
    );
  } finally {
    await fake.cleanup();
  }
});
