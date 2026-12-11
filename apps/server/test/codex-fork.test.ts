import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventPayload, SessionEvent } from '@cc-desk-tunnel/protocol';
import { codexForkPoint } from '../src/codex-fork.ts';

const now = Date.now();
const user = (messageId: string, queuedFollowUp?: true): EventPayload => ({
  type: 'message.user',
  messageId,
  text: messageId,
  scenario: 'chat',
  queuedFollowUp,
});
const events = (...payloads: EventPayload[]): SessionEvent[] =>
  payloads.map((payload, index) => ({
    sessionId: 'source',
    runId: 'run',
    sequence: index + 1,
    createdAt: new Date(now).toISOString(),
    payload,
  }));
const turn = (id: string, ...prompts: string[]) => ({
  id,
  status: 'completed',
  items: prompts.map((clientId) => ({ type: 'userMessage', id: `item-${clientId}`, clientId })),
});

test('forking through a steered turn retains its reply and excludes a queued submission from the next turn', () => {
  const transcript = events(
    user('opening'),
    user('next', true),
    user('steer'),
    { type: 'text.delta', messageId: 'reply', text: 'reply to both' },
    { type: 'message.delivery', messageId: 'next', status: 'received' },
    { type: 'text.delta', messageId: 'later', text: 'later reply' },
  );
  const turns = [turn('first', 'opening', 'steer'), turn('second', 'next')];
  const through = codexForkPoint(transcript, turns, 'steer', true);
  assert.deepEqual(through, {
    boundary: { lastTurnId: 'first' },
    beforeSequence: 5,
    excludedMessages: new Set(['next']),
  });
  const before = codexForkPoint(transcript, turns, 'next', false);
  assert.deepEqual(before, { ...through, boundary: { beforeTurnId: 'second' } });
});

test('legacy terminal history uses the echo, but rejects ambiguous matches', () => {
  const terminal = events(
    {
      type: 'run.status',
      status: 'running',
      surface: 'terminal',
      connectionId: 'peer',
      activity: 'working',
    },
    user('prompt'),
    { type: 'text.delta', messageId: 'reply', text: 'reply' },
    {
      type: 'run.status',
      status: 'running',
      surface: 'terminal',
      connectionId: 'peer',
      activity: 'idle',
    },
  );
  const first = {
    ...turn('first'),
    items: [{ type: 'userMessage', id: 'item', startedAtMs: now, content: [{ text: 'prompt' }] }],
  };
  assert.equal(codexForkPoint(terminal, [first], 'prompt', true).beforeSequence, 5);
  assert.throws(
    () => codexForkPoint(terminal, [first, { ...first, id: 'repeat' }], 'prompt', true),
    { code: 'fork_point' },
  );
});

test('a historical fork includes the native background reply linked to its selected turn', () => {
  const transcript = events(
    user('opening'),
    { type: 'text.delta', messageId: 'initial-reply', text: 'Background task started' },
    { type: 'text.delta', messageId: 'analysis', text: 'The task completed' },
    user('human-follow-up', true),
    { type: 'message.delivery', messageId: 'human-follow-up', status: 'received' },
  );
  const cut = codexForkPoint(
    transcript,
    [
      turn('first', 'opening'),
      { ...turn('background-reply'), rootTurnId: 'first' },
      turn('next', 'human-follow-up'),
    ],
    'opening',
    true,
  );
  assert.deepEqual(cut.boundary, { lastTurnId: 'background-reply' });
  assert.equal(cut.beforeSequence, 5);
});
