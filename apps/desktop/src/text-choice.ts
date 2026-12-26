import type { Turn } from './transcript.ts';

const asksForChoice = (line: string) =>
  /^(?:请(?:在[^。！？]{0,24})?(?:从[^。！？]{0,30})?(?:选择|选一|挑一)|(?:你|您)(?:想|希望|要)[^。！？]{0,24}(?:选|哪)|(?:please\s+)?(?:choose|pick|select)\b|which\s+(?:option|one|approach)\b)/iu.test(
    line,
  );
const listItem = /^ {0,3}(?:[-*+]|\d+[.)、]|[A-Z][.)、])\s+(.+)$/u;

// A completed answer can ask for a decision in Markdown even when the model never invokes the CLI tool.
export function textChoice(turn: Turn | undefined) {
  if (!turn?.question || !turn.endedAt || turn.outcome) return null;
  if (
    turn.steps.some((step) => {
      const items = step.kind === 'work' ? step.items : [step];
      return items.some((item) => item.kind === 'tool' && item.name === 'AskUserQuestion');
    })
  )
    return null;

  const answer = [...turn.steps, turn.answer]
    .flatMap((item) => (item?.kind === 'assistant' ? [item.text] : []))
    .join('\n\n');
  const lines = [];
  let fence: string | undefined;
  for (const line of answer.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (marker && !fence) {
      fence = marker[1];
      lines.push(line);
    } else if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    } else if (line.trim()) lines.push(line);
  }

  let end = lines.length;
  // The last streamed message can be a separate “choose one above,” after the Markdown list.
  while (end && asksForChoice(lines[end - 1].trim())) end--;
  let start = end;
  const labels: string[] = [];
  while (start) {
    const label = listItem.exec(lines[start - 1])?.[1].trim();
    if (!label) break;
    labels.unshift(label.replace(/^\*\*(.+)\*\*$/u, '$1'));
    start--;
  }
  const question = lines[start - 1]?.trim();
  if (
    !question ||
    !asksForChoice(question) ||
    /多选|可选多|select all|choose multiple/iu.test(question)
  )
    return null;
  if (labels.length < 2 || new Set(labels).size !== labels.length) return null;
  return { id: `text-choice:${turn.id}`, question, options: labels.map((label) => ({ label })) };
}
