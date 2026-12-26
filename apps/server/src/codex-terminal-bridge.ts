import type { IncomingMessage } from 'node:http';
import { CodexRequestTimings, spawnTimedCodex } from './codex-request-timing.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { WebSocketServer, WebSocket } from 'ws';
import type { codexTerminal } from './codex-terminal.ts';
import { DomainError } from './errors.ts';

// A private loopback connection gives the native TUI its normal app-server responses and lets Desk
// record the same structured events. The credential belongs only to this TUI and never to the agent's shell.
export async function codexTerminalBridge(
  runtime: ReturnType<typeof codexTerminal>,
  observe: (line: string, fromCli: boolean) => void,
  timings = new CodexRequestTimings(),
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
  let child: ReturnType<typeof spawnTimedCodex> | undefined;
  let closed = false;
  const localPrefix = `desk-${randomUUID()}-`;
  let sequence = 0;
  const questions = new Set<string | number>();
  const answeredQuestions = new Set<string | number>();
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const disconnect = () => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(Error('Codex 终端连接已结束。'));
    }
    pending.clear();
    questions.clear();
    answeredQuestions.clear();
  };
  server.on('connection', (socket) => {
    if (closed || child) {
      socket.close(1008);
      return;
    }
    const proc = (child = spawnTimedCodex(runtime, timings));
    const lines = createInterface({ input: proc.stdout });
    const failed = () => socket.terminate();
    proc.on('error', failed);
    proc.stdin.on('error', failed);
    // stdout can still contain the last item after the process has exited.
    lines.on('line', (line) => {
      if (closed) return;
      try {
        const frame = JSON.parse(line);
        if (!frame.method && typeof frame.id === 'string' && frame.id.startsWith(localPrefix)) {
          const request = pending.get(frame.id);
          if (request) {
            pending.delete(frame.id);
            clearTimeout(request.timer);
            if (frame.error)
              request.reject(
                new DomainError(
                  'terminal_message_rejected',
                  String(frame.error.message).slice(0, 600),
                ),
              );
            else request.resolve(frame.result);
          }
          return;
        }
        if (frame.method === 'item/tool/requestUserInput' && frame.id != null) {
          answeredQuestions.delete(frame.id);
          questions.add(frame.id);
        } else if (frame.method === 'serverRequest/resolved')
          questions.delete(frame.params?.requestId);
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
        const frame = JSON.parse(line);
        if (!frame.method && frame.id != null) {
          if (answeredQuestions.delete(frame.id)) return;
          questions.delete(frame.id);
        }
        observe(line, true);
        proc.stdin.write(line + '\n');
      } catch {
        failed();
      }
    });
    socket.on('close', () => {
      disconnect();
      proc.stdin.end();
    });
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
    answerQuestion(id: string | number, result: unknown) {
      if (!child?.stdin.writable || !questions.delete(id)) return;
      answeredQuestions.add(id);
      child.stdin.write(JSON.stringify({ id, result }) + '\n');
    },
    request<T>(method: string, params: unknown): Promise<T> {
      if (closed || !child?.stdin.writable)
        return Promise.reject(new DomainError('terminal_inactive', 'Codex 终端连接尚未就绪。'));
      const stream = child.stdin;
      const id = localPrefix + ++sequence;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('Codex 未确认发送结果，请查看会话记录。'));
        }, 10000);
        pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
        stream.write(JSON.stringify({ id, method, params }) + '\n');
      });
    },
    close: () => {
      if (closed) return;
      closed = true;
      disconnect();
      for (const ws of server.clients) ws.terminate();
      server.close();
      child?.kill();
    },
  };
}
