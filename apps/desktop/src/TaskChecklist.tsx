import { useId, useState } from 'react';
import { ChevronDown, ChevronUp, Circle, CircleCheck, LoaderCircle } from 'lucide-react';
import type { CodexPlanSteps } from '@cc-desk-tunnel/protocol';

const icons = { pending: Circle, inProgress: LoaderCircle, completed: CircleCheck };
const labels = { pending: '待处理', inProgress: '进行中', completed: '已完成' };

export default function TaskChecklist({
  steps,
  working,
}: {
  steps: CodexPlanSteps;
  working: boolean;
}) {
  const [open, setOpen] = useState(true);
  const listId = useId();
  const done = steps.filter((step) => step.status === 'completed').length;
  const current = steps.find((step) => step.status === 'inProgress');
  if (!steps.length || (done === steps.length && !working)) return null;
  return (
    <section className="codex-task-checklist" aria-label="任务清单">
      <button
        type="button"
        className="codex-task-checklist-toggle"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
      >
        <strong aria-live="polite">
          任务清单 · {done}/{steps.length} 已完成
        </strong>
        {!open && current && <span className="codex-task-current">{current.step}</span>}
        {open ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
      </button>
      <ol id={listId} hidden={!open}>
        {steps.map(({ step, status }, index) => {
          const Icon = icons[status];
          return (
            <li key={index} data-status={status}>
              <span
                className="codex-task-status"
                title={labels[status]}
                aria-label={labels[status]}
                role="img"
              >
                <Icon
                  aria-hidden="true"
                  className={status === 'inProgress' && working ? 'spinning' : undefined}
                />
              </span>
              <span className="codex-task-text">{step}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
