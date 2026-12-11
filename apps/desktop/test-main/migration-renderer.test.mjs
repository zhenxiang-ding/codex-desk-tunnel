import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { markdown } from '../src/exportSession.ts';
import { compareInstructions, copyInstructions } from '../src/instructionsSync.ts';
import { linkTarget } from '../src/links.ts';
import { pathLike } from '../src/pathCode.ts';

test('Markdown range counts Codex queue turns and can exclude immediate follow-ups', () => {
  const session = { id: randomUUID(), title: 'Demo', projectPath: '/work' };
  const runId = randomUUID();
  const events = [];
  function add(payload) {
    events.push({
      sessionId: session.id,
      runId,
      sequence: events.length + 1,
      createdAt: new Date(2026, 11, 11, 1, 0, events.length).toISOString(),
      payload,
    });
  }
  const first = randomUUID(),
    later = randomUUID();
  add({ type: 'message.user', messageId: first, text: 'first question', scenario: 'chat' });
  add({ type: 'run.status', status: 'running' });
  add({ type: 'message.user', messageId: randomUUID(), text: 'same-turn steer', scenario: 'chat' });
  add({ type: 'text.delta', messageId: randomUUID(), text: 'first reply' });
  add({
    type: 'message.user',
    messageId: later,
    text: 'queued question',
    scenario: 'chat',
    queuedFollowUp: true,
  });
  add({ type: 'message.delivery', messageId: later, status: 'received' });
  add({ type: 'thinking.delta', messageId: randomUUID(), text: 'private work' });
  add({ type: 'text.delta', messageId: randomUUID(), text: 'last reply' });
  add({ type: 'run.status', status: 'completed' });
  assert.match(markdown(session, events, { content: 'said' }), /same-turn steer/);
  assert.doesNotMatch(markdown(session, events, { content: 'answers' }), /same-turn steer/);
  const recent = markdown(session, events, { content: 'answers', turns: 1 });
  assert.match(recent, /queued question[\s\S]*last reply/);
  assert.doesNotMatch(recent, /first question|private work/);
});

test('project sync compares regular Codex instructions and keeps conflicting destination files by default', async () => {
  const src = { target: 'local', root: '/source', style: 'posix' };
  const dst = { target: 'server', root: '/destination', style: 'posix' };
  const file = (name, size = 3) => ({ name, kind: 'file', size, mtime: 0 });
  const folder = (name) => ({ name, kind: 'directory', size: 0, mtime: 0 });
  const folders = {
    '/source': [file('AGENTS.md'), folder('.agents'), file('.env')],
    '/source/.agents': [folder('skills')],
    '/source/.agents/skills': [folder('example')],
    '/source/.agents/skills/example': [file('SKILL.md')],
    '/destination': [file('AGENTS.md')],
  };
  const copies = [];
  const fs = {
    list: async (_target, path) => {
      assert.ok(folders[path], `unexpected list of ${path}`);
      return folders[path];
    },
    read: async (target) => ({
      bytes: Buffer.from(target === 'local' ? 'abc' : 'xyz'),
      truncated: false,
    }),
    mkdir: async (_target, dir) => {
      folders[dir] = [];
      const at = dir.lastIndexOf('/');
      folders[dir.slice(0, at)].push(folder(dir.slice(at + 1)));
    },
    transfer: async (_id, request) => {
      copies.push(request);
      return { files: request.from.paths.length };
    },
  };
  const changes = await compareInstructions(fs, src, dst);
  assert.deepEqual(changes, [
    { path: 'AGENTS.md', different: true },
    { path: '.agents/skills/example/SKILL.md', different: false },
  ]);
  assert.equal(
    await copyInstructions(
      fs,
      src,
      dst,
      changes.filter((entry) => !entry.different).map(({ path }) => path),
      false,
    ),
    1,
  );
  assert.equal(copies[0].conflict, 'skip');
  assert.equal(copies[0].to.dir, '/destination/.agents/skills/example');
});

test('chat paths use an explicit host and skip shell examples and mismatched paths', () => {
  const place = {
    here: true,
    browser: false,
    projectPath: 'D:\\work',
    hosts: new Map([['server', { id: 'server', name: 'VPS', windows: false }]]),
  };
  assert.ok(pathLike('server:/app/AGENTS.md:5'));
  assert.ok(pathLike('src/app.ts:42'));
  assert.ok(!pathLike('setting=/path'));
  assert.ok(!pathLike('…/missing'));
  assert.deepEqual(linkTarget('server:/app/AGENTS.md:5', place), {
    kind: 'elsewhere',
    path: '/app/AGENTS.md',
    reason: '文件位于 VPS。',
    sessionPath: true,
    deviceId: 'server',
    line: 5,
  });
  assert.equal(linkTarget('device-unknown:/app/a.ts', place), null);
  assert.equal(linkTarget('/app/a.ts', place).sessionPath, undefined);
});
