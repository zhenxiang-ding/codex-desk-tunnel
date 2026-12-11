import type { SessionEvent } from '@cc-desk-tunnel/protocol';
import { DomainError } from './errors.ts';

export type ForkTurn = {
  id: string;
  rootTurnId?: string | null;
  status: string;
  items: {
    type: string;
    id: string;
    clientId?: string | null;
    startedAtMs?: number | null;
    content?: { text?: string; path?: string; name?: string }[];
  }[];
};

// Codex persists the client message ID in new and existing Desk Tunnel chats. Older terminal
// transcripts have proxy-generated IDs, so match their echoed text and native item time.
export function codexForkPoint(
  events: SessionEvent[],
  turns: ForkTurn[],
  messageId: string,
  through: boolean,
) {
  const nativeIds = new Map<string, number>();
  const echoes = new Map<string, { turn: number; at: number }[]>();
  turns.forEach((turn, index) => {
    for (const item of turn.items) {
      if (item.type !== 'userMessage') continue;
      nativeIds.set(item.id, index);
      if (item.clientId) nativeIds.set(item.clientId, index);
      if (item.startedAtMs == null || !item.content) continue;
      const text = item.content
        .map((input) => input.text ?? input.path ?? input.name ?? '')
        .filter(Boolean)
        .join('\n');
      const candidates = echoes.get(text) ?? [];
      candidates.push({ turn: index, at: item.startedAtMs });
      echoes.set(text, candidates);
    }
  });
  const terminals = new Set<string>();
  const receipts = new Map<string, number>();
  for (const { payload, runId, sequence } of events) {
    if (payload.type === 'run.status' && payload.surface === 'terminal') terminals.add(runId);
    if (payload.type === 'message.delivery' && payload.status === 'received')
      receipts.set(payload.messageId, sequence);
  }
  const prompts = events.flatMap((event) => {
    const { payload, runId } = event;
    if (payload.type !== 'message.user') return [];
    let turn = nativeIds.get(payload.codexItemId ?? payload.messageId);
    if (turn === undefined && !payload.codexItemId && terminals.has(runId)) {
      const at = Date.parse(event.createdAt);
      const candidates = new Set(
        echoes
          .get(payload.text)
          ?.filter((item) => Math.abs(at - item.at) < 5000)
          .map((item) => item.turn),
      );
      if (candidates.size === 1) turn = candidates.values().next().value;
    }
    return [
      {
        id: payload.messageId,
        turn,
        runId,
        start: payload.queuedFollowUp ? receipts.get(payload.messageId) : event.sequence,
        queued: payload.queuedFollowUp,
      },
    ];
  });
  const point = prompts.find((prompt) => prompt.id === messageId);
  if (!point) throw new DomainError('not_found', '消息不存在。');
  const turn = point.turn;
  if (turn === undefined || point.start === undefined || turns[turn].status === 'inProgress')
    throw new DomainError('fork_point', '这条消息没有可分叉的 Codex 原生轮次。');

  const opening = prompts.filter((prompt) => prompt.turn === turn && prompt.start !== undefined);
  const start = Math.min(...opening.map((prompt) => prompt.start!));
  let beforeSequence: number | undefined = start;
  let lastTurn = turn;
  if (through) {
    // Automatic background replies share the original root and have no corresponding Desk user message.
    const root = turns[turn].rootTurnId ?? turns[turn].id;
    const humanTurns = new Set(prompts.map((prompt) => prompt.turn));
    while (turns[lastTurn + 1]?.rootTurnId === root && !humanTurns.has(lastTurn + 1)) lastTurn++;
    const last = Math.max(...opening.map((prompt) => prompt.start!));
    const next = prompts
      .filter(
        (prompt) =>
          prompt.start !== undefined &&
          prompt.start > last &&
          (prompt.runId !== point.runId || (prompt.turn !== undefined && prompt.turn > lastTurn)),
      )
      .reduce<(typeof prompts)[number] | undefined>(
        (earliest, prompt) => (!earliest || prompt.start! < earliest.start! ? prompt : earliest),
        undefined,
      );
    const idle =
      terminals.has(point.runId) &&
      events.find(
        ({ sequence, runId, payload }) =>
          sequence > last &&
          runId === point.runId &&
          payload.type === 'run.status' &&
          payload.activity === 'idle',
      );
    const report =
      turns[lastTurn + 1] &&
      next?.turn !== lastTurn + 1 &&
      !idle &&
      events.findLast(
        ({ sequence, runId, payload }) =>
          sequence > last &&
          sequence < (next?.start ?? Infinity) &&
          runId === point.runId &&
          payload.type === 'turn.stats' &&
          opening.some((prompt) => prompt.id === payload.messageId),
      );
    const boundary = Math.min(
      next?.start ?? Infinity,
      idle ? idle.sequence + 1 : Infinity,
      report ? report.sequence + 1 : Infinity,
    );
    if (!Number.isFinite(boundary) && turns[lastTurn + 1])
      throw new DomainError('fork_point', '无法确认这一轮在本地历史中的结束位置。');
    beforeSequence = Number.isFinite(boundary) ? boundary : undefined;
  }
  // An accepted queued prompt is displayed at its receipt. Its submission may already be in the
  // retained transcript even when that receipt and the whole native turn are beyond the fork.
  const excludedMessages = new Set(
    prompts
      .filter(
        (prompt) =>
          (prompt.queued &&
            (prompt.start === undefined || prompt.start >= (beforeSequence ?? Infinity))) ||
          (prompt.turn !== undefined && (through ? prompt.turn > lastTurn : prompt.turn >= turn)),
      )
      .map((prompt) => prompt.id),
  );
  return {
    boundary: through ? { lastTurnId: turns[lastTurn].id } : { beforeTurnId: turns[turn].id },
    beforeSequence,
    excludedMessages,
  };
}
