import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { tunnelCarrierSchema } from '@cc-desk-tunnel/protocol';
import { openCarrier } from '../electron/tunnel-carrier.mjs';
import { CodexItems } from '../../server/src/codex-items.ts';
import { Tunnel } from '../../server/src/tunnel.ts';

test(
  'one authenticated HTTP/2 carrier delivers bidirectional SSH and user forwards',
  { timeout: 10000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'cxdt-carrier-'));
    const tunnel = new Tunnel(
      { pairMs: 3000 },
      root,
      randomUUID(),
      () => {
        assert.fail('Once connected, SSH must use the HTTP/2 carrier');
      },
      () => {},
    );
    const offer = await tunnel.start();
    const endpoint = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(endpoint, 'listening');
    const attached = new Promise((resolve) =>
      endpoint.once('connection', (socket) => {
        socket.once('message', (raw) => {
          const frame = tunnelCarrierSchema.parse(JSON.parse(raw.toString()));
          assert.equal(frame.connectionId, offer.connectionId);
          assert.ok(tunnel.matches(frame.secret));
          assert.ok(tunnel.attachCarrier(socket));
          resolve();
        });
      }),
    );
    const echo = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('data', (chunk) => socket.write(chunk));
      socket.on('end', () => socket.end(' done'));
    }).listen(0, '127.0.0.1');
    await once(echo, 'listening');
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(() => resolve()));
    const id = randomUUID();
    let accepted = 0;
    const client = openCarrier(
      offer,
      (target) =>
        target === 'ssh' || target === `forward-${id}`
          ? { host: '127.0.0.1', port: echo.address().port }
          : undefined,
      async () => {
        const socket = new WebSocket(`ws://127.0.0.1:${endpoint.address().port}`);
        await once(socket, 'open');
        accepted++;
        return socket;
      },
      (message) => assert.fail(message),
    );
    t.after(async () => {
      client.close();
      await tunnel.close();
      endpoint.close();
      echo.close();
      rmSync(root, { recursive: true, force: true });
    });
    await attached;
    assert.deepEqual(await tunnel.offerForwards([{ id, port }]), [{ id, port, ready: true }]);
    async function exchange(port, text) {
      const socket = connect({ port, host: '127.0.0.1' });
      const received = [];
      socket.on('data', (chunk) => received.push(chunk));
      socket.end(text);
      await once(socket, 'end');
      return Buffer.concat(received).toString();
    }
    assert.deepEqual(await Promise.all([exchange(tunnel.port, 'ssh'), exchange(port, 'forward')]), [
      'ssh done',
      'forward done',
    ]);
    assert.equal(accepted, 1);
    await tunnel.offerForwards([]);
    await assert.rejects(once(connect({ port, host: '127.0.0.1' }), 'connect'), /ECONNREFUSED/);
  },
);

test('Codex counts live shells and distinct agent threads independently of tool completion', () => {
  const events = [];
  const items = new CodexItems((event) => events.push(event));
  items.item({ type: 'commandExecution', id: 'shell', status: 'inProgress' }, false);
  items.item(
    {
      type: 'collabAgentToolCall',
      id: 'spawn',
      tool: 'spawnAgent',
      agentsStates: { a: { status: 'running' }, b: { status: 'pendingInit' } },
    },
    true,
  );
  items.item({ type: 'commandExecution', id: 'shell', status: 'completed' }, true);
  items.item(
    {
      type: 'collabAgentToolCall',
      id: 'wait',
      tool: 'wait',
      agentsStates: { a: { status: 'completed' }, b: { status: 'running' } },
    },
    true,
  );
  assert.deepEqual(
    events.filter(({ type }) => type === 'codex.activity'),
    [
      { type: 'codex.activity', shells: 1, agents: 0 },
      { type: 'codex.activity', shells: 1, agents: 2 },
      { type: 'codex.activity', shells: 0, agents: 2 },
      { type: 'codex.activity', shells: 0, agents: 1 },
    ],
  );
});
