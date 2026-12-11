import { useState } from 'react';
import type { Session } from '@cc-desk-tunnel/protocol';
import type { ExportOptions } from './exportSession.ts';
import { Modal } from './ui.tsx';

export default function ExportDialog({
  session,
  save,
  close,
}: {
  session: Session;
  save: (options: ExportOptions) => Promise<void>;
  close: () => void;
}) {
  const [content, setContent] = useState<ExportOptions['content']>('all');
  const [recent, setRecent] = useState(false);
  const [count, setCount] = useState('20');
  const [saving, setSaving] = useState(false);
  return (
    <Modal
      title="导出 Markdown"
      onClose={() => {
        if (!saving) close();
      }}
      closeOnEscape={!saving}
    >
      <form
        className="dialog-form"
        onSubmit={async (event) => {
          event.preventDefault();
          setSaving(true);
          try {
            await save({ content, ...(recent && { turns: Number(count) }) });
          } finally {
            close();
          }
        }}
      >
        <p className="muted">{session.title}</p>
        <label>
          导出内容
          <select
            value={content}
            onChange={(event) => setContent(event.target.value as ExportOptions['content'])}
            disabled={saving}
          >
            <option value="all">全部步骤</option>
            <option value="said">问答和即时补充</option>
            <option value="answers">仅问答</option>
          </select>
        </label>
        <label>
          导出范围
          <select
            value={recent ? 'recent' : 'all'}
            onChange={(event) => setRecent(event.target.value === 'recent')}
            disabled={saving}
          >
            <option value="all">全部轮次</option>
            <option value="recent">最近几轮</option>
          </select>
        </label>
        {recent && (
          <label>
            轮数
            <input
              type="number"
              value={count}
              min={1}
              max={9999}
              required
              onChange={(event) => setCount(event.target.value)}
              disabled={saving}
            />
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={close}>
            取消
          </button>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? '正在读取历史…' : '导出'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
