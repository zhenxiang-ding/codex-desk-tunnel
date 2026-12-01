import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { CodexCommandView } from '../src/codex-command-view.ts';
test('a slash is submitted once at the composer, never at onboarding or on redraw', async () => {
  const writes: string[] = [];
  const reports: string[] = [];
  const view = new CodexCommandView(
    '/mcp',
    (data) => writes.push(data),
    (data) => reports.push(data),
  );
  try {
    view.output('Trust this directory?');
    await wait(15);
    assert.deepEqual(writes, []);
    view.output('\x1b[2J\x1b[H› ');
    await wait(15);
    assert.deepEqual(writes, ['/mcp']);
    view.output('/mcp');
    await wait(15);
    assert.deepEqual(writes, ['/mcp', '\r']);
    view.output('\x1b[2J\x1b[H/mcp\r\nNo tools configured.\r\n› ');
    await wait(15);
    assert.deepEqual(reports, ['No tools configured.']);
    assert.deepEqual(writes, ['/mcp', '\r']);
    view.observe(JSON.stringify({ id: 2, method: 'turn/start' }), true);
    assert.equal(view.working, true);
    view.observe(JSON.stringify({ id: 2, result: { turn: { id: 'a' } } }), false);
    assert.equal(view.working, true);
    view.observe(
      JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'a' } } }),
      false,
    );
    assert.equal(view.working, false);
    assert.throws(() => view.input('text', 'value\x1b\r'));
  } finally {
    view.dispose();
  }
});
test('wrapped arguments are submitted once after the full command has been echoed', async () => {
  const text = '/review ' + 'long review '.repeat(16) + 'end';
  const writes: string[] = [];
  const view = new CodexCommandView(text, (data) => writes.push(data));
  try {
    view.output('› ');
    await wait(15);
    view.output(text.slice(0, 80) + '\r\n  ' + text.slice(80, 160) + '\r\n  ' + text.slice(160));
    await wait(15);
    assert.deepEqual(writes, [text, '\r']);
  } finally {
    view.dispose();
  }
});
