import { useState } from 'react';
import { compareInstructions, copyInstructions } from './instructionsSync.ts';
import type { Side } from './instructionsSync.ts';
import { Modal } from './ui.tsx';
import { parentOf } from './files.ts';

export default function SyncInstructionsDialog({
  computer,
  server,
  close,
}: {
  computer: Side;
  server: Side;
  close: () => void;
}) {
  const [toServer, setToServer] = useState(true);
  const [changes, setChanges] = useState<Awaited<ReturnType<typeof compareInstructions>> | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const from = toServer ? computer : server;
  const to = toServer ? server : computer;
  const selected = changes?.filter(({ different }) => !different || overwrite) ?? [];
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await work();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="同步 Codex 项目说明与技能"
      onClose={() => {
        if (!busy) close();
      }}
      closeOnEscape={!busy}
    >
      <div className="dialog-form">
        <label>
          同步方向
          <select
            value={String(toServer)}
            disabled={busy}
            onChange={(event) => {
              setToServer(event.target.value === 'true');
              setChanges(null);
              setOverwrite(false);
              setNote('');
              setError('');
            }}
          >
            <option value="true">项目电脑 → 此会话的服务端目录</option>
            <option value="false">此会话的服务端目录 → 项目电脑</option>
          </select>
        </label>
        <p>
          同步 AGENTS.md、AGENTS.override.md 与 .agents/skills。服务端的副本从下一次启动 Codex
          时读取。
        </p>
        {changes && (
          <>
            {changes.length ? (
              <ul className="instructions-sync-list" aria-label="待同步的文件">
                {changes.map(({ path, different }) => (
                  <li key={path}>
                    <code>{path}</code> · {different ? '内容不同' : '新增'}
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status">文件已一致。</p>
            )}
            {changes.some(({ different }) => different) && (
              <label>
                <input
                  type="checkbox"
                  checked={overwrite}
                  disabled={busy}
                  onChange={(event) => setOverwrite(event.target.checked)}
                />
                覆盖目标中的同名文件
              </label>
            )}
          </>
        )}
        {note && <p role="status">{note}</p>}
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const files = window.desktop!.files;
                await files.mkdir('server', parentOf(server.style, server.root)).catch(() => {});
                await files.mkdir('server', server.root).catch(() => {});
                setChanges(await compareInstructions(files, from, to));
              })
            }
          >
            比较文件
          </button>
          <button
            type="button"
            className="button primary"
            disabled={busy || !selected.length}
            onClick={() =>
              void act(async () => {
                const files = window.desktop!.files;
                const count = await copyInstructions(
                  files,
                  from,
                  to,
                  selected.map(({ path }) => path),
                  overwrite,
                );
                setNote(`已同步 ${count} 个文件。`);
                setChanges(null);
                setOverwrite(false);
              })
            }
          >
            开始同步
          </button>
        </div>
      </div>
    </Modal>
  );
}
