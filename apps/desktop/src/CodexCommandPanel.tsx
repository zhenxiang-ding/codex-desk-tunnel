import { useEffect, useRef, useState } from 'react';
import type { Command, ServerMessage } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';

type Key = Extract<Command, { type: 'codex.command.input' }>['key'];
type View = Extract<ServerMessage, { type: 'codex.command.state' }>;
const keys: [Key, string][] = [
  ['up', '↑'],
  ['down', '↓'],
  ['left', '←'],
  ['right', '→'],
  ['enter', '确认'],
  ['back', '返回（Esc）'],
  ['tab', 'Tab'],
  ['space', '空格'],
  ['backspace', '退格'],
  ['pageUp', '上一页'],
  ['pageDown', '下一页'],
];

export default function CodexCommandPanel({
  client,
  sessionId,
  interactionId,
  name,
  hide,
}: {
  client: ProxyClient;
  sessionId: string;
  interactionId: string;
  name: string;
  hide: () => void;
}) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState(''),
    [text, setText] = useState(''),
    [busy, setBusy] = useState(false);
  const output = useRef<HTMLPreElement>(null),
    locked = useRef(false);
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let ended = false;
      try {
        const next = await client.fetch({ type: 'codex.command.view', sessionId, interactionId });
        if (live)
          setView((old) =>
            next.finished && old ? { ...old, finished: true, active: false } : next,
          );
        ended = next.finished;
      } catch (e) {
        if (live) setError((e as Error).message);
      }
      if (live && !ended) timer = setTimeout(read, 500);
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, sessionId, interactionId]);
  useEffect(() => {
    const el = output.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view?.revision]);
  async function input(key: Key, value?: string) {
    if (!view || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await client.fetch({
        type: 'codex.command.input',
        sessionId,
        interactionId,
        revision: view.revision,
        key,
        value,
      });
      setView(next);
      if (key === 'text') setText('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function finish() {
    setBusy(true);
    setError('');
    try {
      await client.request({ type: 'codex.command.finish', sessionId, interactionId });
      hide();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <section className="codex-command-panel" aria-label={name + ' 命令操作'}>
      <header>
        <strong>{name}</strong>
        <button type="button" className="button" onClick={hide}>
          收起
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      <pre
        ref={output}
        tabIndex={0}
        aria-label="命令输出"
        onKeyDown={(e) => {
          const key = (
            {
              ArrowUp: 'up',
              ArrowDown: 'down',
              ArrowLeft: 'left',
              ArrowRight: 'right',
              Enter: 'enter',
              Escape: 'back',
              Backspace: 'backspace',
              ' ': 'space',
            } as Record<string, Key>
          )[e.key];
          if (key && !view?.finished) {
            e.preventDefault();
            void input(key);
          }
        }}
      >
        {view?.lines.length
          ? view.lines.join('\n')
          : view?.finished
            ? '命令已结束。'
            : '正在读取 Codex 命令选项…'}
      </pre>
      {view && !view.finished && (
        <>
          <div className="command-keys">
            {keys.map(([key, label]) => (
              <button
                type="button"
                className="button"
                disabled={busy}
                key={key}
                onClick={() => void input(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (text) void input('text', text);
            }}
          >
            <input
              className="field"
              aria-label="命令参数或回复"
              value={text}
              maxLength={2000}
              onChange={(e) => setText(e.target.value)}
            />
            <button className="button" disabled={!text || busy}>
              填入
            </button>
            <button
              type="button"
              className="button"
              disabled={view.active || busy}
              onClick={() => void finish()}
            >
              结束交互
            </button>
          </form>
        </>
      )}
    </section>
  );
}
