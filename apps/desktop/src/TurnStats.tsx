import { Database } from 'lucide-react';
import type { TurnStats as Stats } from '@cc-desk-tunnel/protocol';
import { usePrefs } from './prefs.ts';
import { statFields, summaryText } from './turnStats.ts';
import { usePopover } from './usePopover.ts';

// The button under a reply: what the turn used and how fast the model was. Opens a card with the full figures.
export default function TurnStats({ stats }: { stats?: Stats }) {
  const { stats: prefs } = usePrefs();
  const { open, setOpen, container, card } = usePopover();
  if (!prefs.enabled) return null;
  const rows = statFields.flatMap((field) => {
    const value = stats && field.value(stats);
    return value == null ? [] : [{ field, value }];
  });
  const summary = stats && summaryText(stats, prefs.summary);

  const total = rows.find(({ field }) => field.key === 'tokens');
  return (
    <div className="turn-stats" ref={container}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <Database />
        {summary || '用量明细'}
      </button>
      {open && (
        <div className="turn-stats-card" role="dialog" aria-label="本轮用量" ref={card}>
          <header>
            <Database />
            <strong>本轮用量</strong>
            {total && <b>{total.value}</b>}
          </header>
          <dl>
            {rows
              .filter((row) => row !== total)
              .map(({ field, value }) => (
                <div key={field.key}>
                  <dt>{field.label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
          </dl>
          {!stats && <p>Codex 未返回本轮请求的用量。</p>}
          {stats && stats.ttftMs == null && (
            <p>
              {stats.preSamplingMs != null
                ? '首字为估算值，取引擎总耗时减去采样和流式输出的耗时。'
                : '本轮记录缺少首个输出 token 的时间戳。'}
            </p>
          )}
          {stats &&
            stats.outputPerSecond == null &&
            stats.modelMs > 0 &&
            stats.outputTokens > 0 && <p>含等待的平均速度按输出 token 数除以记录的总用时计算。</p>}
          {stats?.partial && <p>部分模型请求的记录还没有到达，以上数字可能偏小。</p>}
        </div>
      )}
    </div>
  );
}
