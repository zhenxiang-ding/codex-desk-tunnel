import { Check, Circle, CircleDot } from 'lucide-react';
import type { CodexPlanSteps } from '@cc-desk-tunnel/protocol';

const icons = { pending: Circle, inProgress: CircleDot, completed: Check };
const labels = { pending: '待处理', inProgress: '进行中', completed: '已完成' };

export default function TaskChecklist({ steps }: { steps: CodexPlanSteps }) {
  const done = steps.filter((step) => step.status === 'completed').length;
  return (
    <details className="codex-task-checklist">
      <summary>
        任务清单 · {done}/{steps.length} 已完成
      </summary>
      <ol>
        {steps.map(({ step, status }, index) => {
          const Icon = icons[status];
          return (
            <li key={index} data-status={status}>
              <span title={labels[status]} aria-label={labels[status]} role="img">
                <Icon aria-hidden="true" />
              </span>
              {step}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
