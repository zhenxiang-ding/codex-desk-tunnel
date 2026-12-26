import { useState } from 'react';
import { Check, X } from 'lucide-react';
import { codexQuestionsSchema } from '@cc-desk-tunnel/protocol';

type Question = {
  id?: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  isOther?: boolean;
  isSecret?: boolean;
  options?: { label: string; description?: string }[] | null;
};
// The input of Claude Code's AskUserQuestion tool, as far as it can be shown; null when it is something else.
export function questionsOf(input: string): Question[] | null {
  try {
    const { questions } = JSON.parse(input);
    if (!Array.isArray(questions) || !questions.length) return null;
    const usable = questions.every(
      (item) =>
        typeof item?.question === 'string' &&
        (item.options == null ||
          (Array.isArray(item.options) &&
            item.options.every(
              (option: unknown) => typeof (option as { label?: unknown })?.label === 'string',
            ))),
    );
    return usable ? questions : null;
  } catch {
    return null;
  }
}
export function codexQuestionsOf(input: string): Question[] | null {
  try {
    const { provider, questions } = JSON.parse(input);
    const parsed = codexQuestionsSchema.safeParse(questions);
    return provider === 'codex' && parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Claude's question with its choices. Every question also takes an answer in the user's own words, as the
// official interface does. Answers go back keyed by the question's text; several choices are joined.
export default function QuestionCard({
  questions,
  busy,
  answer,
  skip,
  codex = false,
}: {
  questions: Question[];
  busy: boolean;
  answer: (answers: Record<string, string>) => void;
  skip: () => void;
  codex?: boolean;
}) {
  const [chosen, setChosen] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const answers = Object.fromEntries(
    questions.map(({ id, question }) => [
      id ?? question,
      [
        ...(chosen[id ?? question] ?? []),
        ...(other[id ?? question]?.trim() ? [other[id ?? question].trim()] : []),
      ].join(', '),
    ]),
  );
  const complete = Object.values(answers).every(Boolean);
  return (
    <form
      className="question-card"
      aria-label={codex ? 'Codex 的提问' : 'Claude 的提问'}
      onSubmit={(event) => {
        event.preventDefault();
        if (complete) answer(answers);
      }}
    >
      {questions.map(({ id, question, header, multiSelect, options, isOther, isSecret }) => {
        const key = id ?? question;
        return (
          <fieldset key={key} disabled={busy}>
            <legend>
              {header && <span className="question-header">{header}</span>}
              {question}
              {multiSelect && <small>可多选</small>}
            </legend>
            {options?.map(({ label, description }, index) => {
              const picked = chosen[key]?.includes(label) ?? false;
              return (
                <button
                  type="button"
                  key={index}
                  role={multiSelect ? 'checkbox' : 'radio'}
                  aria-checked={picked}
                  aria-label={label}
                  className="question-option"
                  onClick={() => {
                    setChosen((current) => {
                      const now = current[key] ?? [];
                      return {
                        ...current,
                        [key]: !multiSelect
                          ? picked
                            ? []
                            : [label]
                          : picked
                            ? now.filter((item) => item !== label)
                            : [...now, label],
                      };
                    });
                    // One choice among alternatives replaces an answer typed before.
                    if (!multiSelect) setOther((current) => ({ ...current, [key]: '' }));
                  }}
                >
                  <span>
                    {label}
                    {description && <small>{description}</small>}
                  </span>
                  {picked && <Check />}
                </button>
              );
            })}
            {(!codex || !options?.length || isOther) && (
              <input
                aria-label={`其他回答：${question}`}
                placeholder={options?.length ? '其他（自己写）' : '输入回答'}
                type={isSecret ? 'password' : 'text'}
                maxLength={2000}
                value={other[key] ?? ''}
                onChange={(event) => {
                  setOther((current) => ({ ...current, [key]: event.target.value }));
                  if (!multiSelect && event.target.value)
                    setChosen((current) => ({ ...current, [key]: [] }));
                }}
              />
            )}
          </fieldset>
        );
      })}
      <div className="approval-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={skip}>
          <X />
          不回答
        </button>
        <button type="submit" className="button primary" disabled={busy || !complete}>
          <Check />
          提交回答
        </button>
      </div>
    </form>
  );
}
