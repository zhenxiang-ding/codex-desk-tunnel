import type { Session, SessionEvent } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';
import { conversation, planOf } from './transcript.ts';
import type { Step } from './transcript.ts';
import { pictureNote, toolPictures } from './pictures.ts';

export type ExportOptions = { content: 'all' | 'said' | 'answers'; turns?: number };

function exportTurns(events: SessionEvent[]) {
  const queued = new Set(
    events.flatMap(({ payload }) =>
      payload.type === 'message.user' && payload.queuedFollowUp ? [payload.messageId] : [],
    ),
  );
  return conversation(events).map((turn) => ({
    turn,
    startsTurn: !!turn.question && (!turn.joined || queued.has(turn.question.id)),
  }));
}

// A fence longer than any run of backticks inside, so the content cannot close it early.
function fenced(text: string) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

// A picture a tool looked at is named by its type and size, not written out as its data.
function toolOutput(output: string) {
  const pictures = toolPictures(output);
  return pictures
    ? [pictures.text, ...pictures.pictures.map(pictureNote)].filter(Boolean).join('\n')
    : output;
}

// The whole session as one Markdown document: questions, answers, and under each answer what was done to
// reach it — thinking, tool calls with their input and output — folded into <details>.
export function markdown(
  session: Session,
  events: SessionEvent[],
  options: ExportOptions = { content: 'all' },
) {
  const parts = [
    `# ${session.title}`,
    `- 项目：\`${session.projectPath}\`\n- 导出时间：${new Date().toLocaleString('zh-CN')}`,
  ];
  const step = (item: Step): string[] => {
    if (item.kind === 'assistant') return [item.text];
    if (item.kind === 'notice' || item.kind === 'note') return [`> ${item.text}`];
    if (item.kind === 'compact')
      return [
        `> ${item.endedAt ? '上下文已压缩' : '上下文压缩未完成'}${item.previousTokens == null ? '' : ` · 压缩前 ${item.previousTokens.toLocaleString()} tokens`}`,
      ];
    if (item.kind === 'tool') {
      const found = planOf(item.input);
      return found
        ? [`### 计划 · ${item.status}\n\n${found.plan}`]
        : [
            `<details>\n<summary>工具 ${item.name} · ${item.status}</summary>\n\n${fenced(item.input)}\n</details>`,
          ];
    }
    if (item.kind !== 'work') return [];
    return item.items.map((work) =>
      work.kind === 'tool'
        ? `<details>\n<summary>工具 ${work.name} · ${work.status}</summary>\n\n${fenced(work.input)}\n\n${work.output ? fenced(toolOutput(work.output)) : ''}\n</details>`
        : `<details>\n<summary>思考</summary>\n\n${work.text}\n</details>`,
    );
  };
  const turns = exportTurns(events);
  const starts = turns.flatMap(({ startsTurn }, index) => (startsTurn ? [index] : []));
  const from = options.turns ? (starts.at(-options.turns) ?? 0) : 0;
  for (const { turn, startsTurn } of turns.slice(from)) {
    if (turn.question && !turn.question.continued && (options.content !== 'answers' || startsTurn))
      parts.push(
        `## 你 · ${new Date(turn.question.at).toLocaleString('zh-CN')}`,
        turn.question.text,
      );
    const body = [
      ...(options.content === 'all' ? turn.steps.flatMap(step) : []),
      ...(turn.answer ? [turn.answer.text] : []),
    ];
    if (body.length) parts.push('## 助手', ...body);
    if (options.content === 'all')
      for (const notice of turn.notices) parts.push(`> ${notice.text}`);
  }
  return `${parts.join('\n\n')}\n`;
}

// Only part of a long session is in memory; the rest is fetched page by page before writing.
export async function exportSession(client: ProxyClient, session: Session, options: ExportOptions) {
  if (client.state.selectedId !== session.id) client.select(session.id);
  await client.waitForHistory(session.id);
  let events = client.shown(session.id);
  const history = client.state.history[session.id];
  // The oldest question in a page can follow a question on the preceding page.
  const enough = () =>
    !!options.turns &&
    exportTurns(events).filter(({ startsTurn }) => startsTurn).length > options.turns;
  if (history?.hasEarlier && !enough())
    for await (const page of client.earlierPages(session.id, history.firstSequence)) {
      events = [...page, ...events];
      if (enough()) break;
    }
  const text = markdown(session, events, options);
  const name = `${session.title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() || '会话'}.md`;
  if (window.desktop) return window.desktop.saveFile(name, text);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  link.download = name;
  link.click();
  URL.revokeObjectURL(link.href);
  return true;
}
