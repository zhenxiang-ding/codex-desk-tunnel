import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { eventPayloadSchema, type EventPayload } from '@cc-desk-tunnel/protocol';
import { codexTerminalEvents } from '../src/codex-terminal-events.ts';
import {
  nativeQuestionResponse,
  requestCodexAnswers,
  type PendingCodexQuestions,
} from '../src/codex-questions.ts';
import { transcript } from '../../desktop/src/transcript.ts';
import { describe } from '../../desktop/src/activity.ts';

test('a native terminal question opens and resolves through the desktop approval events', async () => {
  const threadId = randomUUID();
  const events: EventPayload[] = [];
  const pending: PendingCodexQuestions = new Map();
  const lifetime = new AbortController();
  let resolveResponse!: (value: ReturnType<typeof nativeQuestionResponse>) => void;
  const response = new Promise<ReturnType<typeof nativeQuestionResponse>>((resolve) => {
    resolveResponse = resolve;
  });
  const emit = (event: EventPayload) => events.push(event);
  const accept = codexTerminalEvents(
    '/work',
    threadId,
    () => {},
    emit,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      open: (_, toolId, questions, blocking) => {
        void requestCodexAnswers(pending, toolId, questions, blocking, lifetime.signal, emit).then(
          (reply) => resolveResponse(nativeQuestionResponse(questions, reply)),
        );
      },
      close: () => lifetime.abort(),
    },
  );
  const options = [{ label: '草稿，稍后发布', description: '先预览' }];
  const payload = {
    threadId,
    itemId: 'question',
    questions: [{ id: 'route', question: '如何处理？', options }],
  };
  accept(JSON.stringify({ id: 42, method: 'item/tool/requestUserInput', params: payload }), false);
  assert.deepEqual(
    events.map((event) => event.type),
    ['tool.requested', 'approval.requested'],
  );
  const approval = events.find((event) => event.type === 'approval.requested')!;
  pending.get(approval.approvalId)?.reply(true, { route: options[0].label });
  assert.deepEqual(await response, { answers: { route: { answers: ['草稿，稍后发布'] } } });
  accept(
    JSON.stringify({ method: 'serverRequest/resolved', params: { threadId, requestId: 42 } }),
    false,
  );
  assert.deepEqual(
    events.map((event) => event.type),
    ['tool.requested', 'approval.requested', 'approval.resolved', 'tool.result'],
  );
  assert.equal(pending.size, 0);
});

test('terminal compaction reports the accepted command against its own completed turn', () => {
  const threadId = randomUUID();
  const events: EventPayload[] = [];
  const reports: unknown[][] = [];
  const accept = codexTerminalEvents(
    '/work',
    threadId,
    () => {},
    (event) => events.push(event),
    () => {},
    (...args) => reports.push(args),
  );
  const send = (frame: unknown, cli = false) => accept(JSON.stringify(frame), cli);
  const turn = (method: string, id: string) =>
    send({ method, params: { threadId, turn: { id, status: 'completed', durationMs: 1250 } } });
  send({ id: 1, method: 'thread/resume', params: { threadId } }, true);
  send({ id: 1, result: { thread: { id: threadId, path: '/work/rollout' } } });
  turn('turn/started', 'prior');
  send({ id: 2, method: 'thread/compact/start', params: { threadId } }, true);
  send({ id: 2, result: {} });
  turn('turn/completed', 'prior');
  assert.deepEqual(reports, []);
  turn('turn/started', 'compact');
  const note = (method: string, fields: object) =>
    send({ method, params: { threadId, turnId: 'compact', ...fields } });
  const reading = (totalTokens: number) => {
    const last = {
      inputTokens: totalTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens,
    };
    note('thread/tokenUsage/updated', { tokenUsage: { last, total: last } });
  };
  const item = { id: 'compact-item', type: 'contextCompaction' };
  reading(124039);
  note('item/started', { item });
  reading(8200);
  note('item/completed', { item });
  assert.deepEqual(events.at(-1), {
    type: 'native.compact',
    trigger: 'terminal',
    previousTokens: 124039,
  });
  turn('turn/completed', 'compact');
  const prompt = events.find((event) => event.type === 'message.user');
  assert.equal(prompt?.text, '/compact');
  assert.deepEqual(reports, [
    [
      prompt?.messageId,
      '/work/rollout',
      {
        threadId,
        turnId: 'compact',
        durationMs: 1250,
      },
    ],
  ]);
});

test('native command turns share the desktop transcript across a goal continuation', () => {
  const events: EventPayload[] = [],
    states: string[] = [],
    bound: string[] = [];
  const threadId = randomUUID(),
    sessionId = randomUUID(),
    runId = randomUUID();
  const accept = codexTerminalEvents(
    '/work',
    undefined,
    (id) => bound.push(id),
    (event) => events.push(eventPayloadSchema.parse(event)),
    (s) => states.push(s),
  );
  const send = (frame: unknown, cli = false) => accept(JSON.stringify(frame), cli);
  const note = (method: string, params: object) =>
    send({ method, params: { threadId, ...params } });
  send({ id: 1, method: 'thread/start', params: {} }, true);
  send({
    id: 1,
    result: {
      thread: {
        id: threadId,
        cwd: '/work',
        turns: [{ items: [{ type: 'agentMessage', text: 'old' }] }],
      },
    },
  });
  note('thread/goal/updated', { goal: { objective: '验证构建', status: 'active' } });
  note('turn/started', { turn: { id: 'turn1' } });
  const user = { id: 'q', type: 'userMessage', content: [{ type: 'text', text: '运行构建' }] };
  note('item/started', { item: user });
  note('item/completed', { item: user });
  const command = 'npm run build\n' + 'x'.repeat(32000);
  const shell = { id: 'sh', type: 'commandExecution', command };
  const output = '完整输出\n'.repeat(14000);
  note('item/started', { item: shell });
  note('item/commandExecution/outputDelta', { itemId: 'sh', delta: output.slice(0, 33000) });
  note('item/completed', {
    item: { ...shell, status: 'completed', aggregatedOutput: output, exitCode: 0 },
  });
  note('turn/completed', { turn: { status: 'completed' } });
  note('turn/started', { turn: { id: 'turn2' } });
  const compact = { id: 'compact', type: 'contextCompaction' };
  note('item/started', { item: compact });
  note('item/completed', { item: compact });
  assert.deepEqual(events.slice(-2), [
    { type: 'native.notice', text: 'compacting' },
    { type: 'native.compact', trigger: 'terminal', previousTokens: null },
  ]);
  note('item/agentMessage/delta', { itemId: 'answer', delta: '构建' });
  note('item/completed', { item: { id: 'answer', type: 'agentMessage', text: '构建通过' } });
  note('turn/completed', { turn: { status: 'completed' } });
  send({
    method: 'item/agentMessage/delta',
    params: { threadId: randomUUID(), itemId: 'other', delta: 'other device' },
  });
  assert.deepEqual(bound, [threadId]);
  assert.deepEqual(states, ['working', 'idle', 'working', 'idle']);
  const ui = transcript(
    events.map((payload, sequence) => ({
      payload,
      sequence,
      sessionId,
      runId,
      createdAt: new Date().toISOString(),
    })),
  );
  assert.deepEqual(
    ui.flatMap((i) => (i.kind === 'user' ? [i.text] : [])),
    ['运行构建'],
  );
  assert.deepEqual(
    ui.flatMap((i) => (i.kind === 'assistant' ? [i.text] : [])),
    ['构建通过'],
  );
  const tool = ui.find((i) => i.kind === 'tool')!;
  assert.equal(describe(tool, false).subject, 'npm run build');
  assert.equal(tool.input, command);
  assert.equal(tool.output, output);
  assert.equal(tool.exitCode, 0);
});
