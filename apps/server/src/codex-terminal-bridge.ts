import type { IncomingMessage } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { WebSocketServer, WebSocket } from 'ws';
import type { codexTerminal } from './codex-terminal.ts';

// A private loopback connection gives the native TUI its normal app-server responses and lets Desk
// record the same structured events. The credential belongs only to this TUI and never to the agent's shell.
export async function codexTerminalBridge(
  runtime: ReturnType<typeof codexTerminal>,
  observe: (line: string, fromCli: boolean) => void,
) {
  const token = randomBytes(32).toString('hex');
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    perMessageDeflate: false,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      req.headers.authorization === 'Bearer ' + token && !req.headers.origin,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Codex 终端地址不可用。');
  let child: ReturnType<typeof spawn> | undefined;
  let closed = false;
  server.on('connection', (socket) => {
    if (closed || child) {
      socket.close(1008);
      return;
    }
    const proc = (child = spawn(runtime.file, [...runtime.args, 'app-server'], {
      cwd: runtime.cwd,
      env: runtime.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    }));
    const lines = createInterface({ input: proc.stdout });
    const failed = () => socket.terminate();
    proc.on('error', failed);
    proc.stdin.on('error', failed);
    // stdout can still contain the last item after the process has exited.
    lines.on('line', (line) => {
      if (closed) return;
      try {
        observe(line, false);
        if (socket.readyState === WebSocket.OPEN) socket.send(line);
      } catch {
        failed();
      }
    });
    proc.on('close', () => socket.close());
    socket.on('error', failed);
    socket.on('message', (raw) => {
      const line = raw.toString();
      try {
        observe(line, true);
        proc.stdin.write(line + '\n');
      } catch {
        failed();
      }
    });
    socket.on('close', () => proc.stdin.end());
  });
  return {
    args: [
      '--remote',
      'ws://127.0.0.1:' + address.port,
      '--remote-auth-token-env',
      'CXDT_TUI_TOKEN',
      ...runtime.args.filter((arg) => arg !== '--no-daemon'),
    ],
    env: { ...runtime.env, CXDT_TUI_TOKEN: token },
    close: () => {
      if (closed) return;
      closed = true;
      for (const ws of server.clients) ws.terminate();
      server.close();
      child?.kill();
    },
  };
}
