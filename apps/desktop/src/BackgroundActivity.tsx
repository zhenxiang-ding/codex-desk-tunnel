import type { SessionEvent } from '@cc-desk-tunnel/protocol';

export function activityCounts(events: SessionEvent[], runId?: string) {
  if (!runId) return { shells: 0, agents: 0, other: 0 };
  const activity = events.findLast(
    ({ runId: id, payload }) =>
      id === runId && (payload.type === 'codex.activity' || payload.type === 'native.tasks'),
  )?.payload;
  if (activity?.type === 'codex.activity')
    return { shells: activity.shells, agents: activity.agents, other: 0 };
  const counts = { shells: 0, agents: 0, other: 0 };
  if (activity?.type === 'native.tasks')
    for (const { kind } of activity.tasks) {
      if (/shell|bash|pwsh|command/i.test(kind)) counts.shells++;
      else if (/agent|teammate/i.test(kind)) counts.agents++;
      else counts.other++;
    }
  return counts;
}

export default function BackgroundActivity({
  counts,
  services,
}: {
  counts: ReturnType<typeof activityCounts>;
  services: number;
}) {
  const items = [
    { kind: 'shell', count: counts.shells, label: 'Shell' },
    { kind: 'agent', count: counts.agents, label: counts.agents === 1 ? 'Agent' : 'Agents' },
    { kind: 'service', count: services, label: '后台服务' },
    { kind: 'other', count: counts.other, label: '其他任务' },
  ];
  if (!items.some(({ count }) => count)) return null;
  return (
    <div className="background-activity" role="status" aria-label="运行中的任务">
      {items
        .filter(({ count }) => count > 0)
        .map(({ kind, count, label }) => (
          <span key={kind} data-kind={kind}>
            {count} {label}
          </span>
        ))}
    </div>
  );
}
