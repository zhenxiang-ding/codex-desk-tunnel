import { randomUUID } from 'node:crypto';
import {
  codexTokensSchema,
  codexGoalSchema,
  codexPlanStepsSchema,
  codexQuestionsSchema,
  describeCodexGoal,
  type EventPayload,
  type TerminalActivity,
  type CodexQuestions,
} from '@cc-desk-tunnel/protocol';
import { CodexItems } from './codex-items.ts';
import type { CodexRequestTimings } from './codex-request-timing.ts';
import { codexTitle, type CompactScope } from './codex-session-info.ts';

// Observe the CLI's own RPC connection. Responses that hydrate old turns on resume are never replayed.
export function codexTerminalEvents(
  cwd: string,
  initial: string | undefined,
  bind: (id: string) => void,
  emit: (event: EventPayload) => void,
  activity: (value: TerminalActivity) => void,
  reportCompact?: (messageId: string, path: string | undefined, scope: CompactScope) => void,
  timings?: CodexRequestTimings,
  previousReading?: EventPayload,
  threadReady?: (id: string | undefined) => void,
  received?: (clientMessageId: string) => boolean,
  questions?: {
    open: (
      requestId: string | number,
      toolId: string,
      questions: CodexQuestions,
      blocking: boolean,
    ) => void;
    close: (requestId: string | number) => void;
  },
) {
  let thread = initial,
    model: string | undefined,
    goal: string | undefined;
  let bound = initial;
  let hasPlan = false;
  let items = new CodexItems(emit);
  const users = new Set<string>();
  const opening = new Set<string | number>();
  const commands = new Map<string | number, { threadId: string; text: string }>();
  const prior =
    previousReading?.type === 'codex.usage' && previousReading.threadId === initial
      ? previousReading
      : undefined;
  let lastTotal = prior?.total.totalTokens;
  let lastContext = prior?.last.totalTokens;
  let boundary: { before?: number } | undefined;
  let rolloutPath: string | undefined;
  let compact: { messageId: string; turnId?: string } | undefined;
  return (line: string, fromCli: boolean) => {
    const frame = JSON.parse(line);
    const p = frame.params;
    if (!fromCli && frame.method === 'serverRequest/resolved') questions?.close(p?.requestId);
    if (fromCli) {
      if (['thread/start', 'thread/resume', 'thread/fork'].includes(frame.method) && !p?.ephemeral)
        opening.add(frame.id);
      if (thread && p?.threadId === thread) {
        let text: string | undefined;
        if (frame.method === 'thread/goal/set') text = '/goal ' + (p.objective ?? p.status ?? '');
        if (frame.method === 'thread/goal/clear') text = '/goal clear';
        if (frame.method === 'thread/compact/start') text = '/compact';
        if (frame.method === 'review/start')
          text = '/review ' + (p.target?.instructions ?? p.target?.type ?? '');
        if (text) commands.set(frame.id, { threadId: thread, text: text.trimEnd() });
      }
      return;
    }
    if (!frame.method && commands.has(frame.id)) {
      const command = commands.get(frame.id)!;
      commands.delete(frame.id);
      if (!frame.error && command.threadId === thread) {
        const messageId = randomUUID();
        if (command.text === '/compact') compact = { messageId };
        emit({
          type: 'message.user',
          messageId,
          scenario: 'chat',
          text: command.text,
        });
      }
      return;
    }
    if (!frame.method && opening.delete(frame.id)) {
      const opened = frame.result?.thread;
      if (!opened) return;
      if (opened.id !== thread && opened.cwd !== cwd) {
        thread = undefined;
        threadReady?.(undefined);
        emit({
          type: 'native.notice',
          text: '终端已切换到其他工作目录。该线程的对话保存在它自己的历史中。',
        });
        return;
      }
      if (opened.id !== thread) {
        compact = undefined;
        lastTotal = undefined;
        lastContext = undefined;
        boundary = undefined;
        goal = undefined;
      }
      thread = opened.id;
      threadReady?.(thread);
      rolloutPath = opened.path;
      model = frame.result.model;
      return;
    }
    if (
      frame.method === 'item/tool/requestUserInput' &&
      thread &&
      (p?.threadId === thread || items.activity.agents.has(p?.threadId))
    ) {
      if (p.isBlocking !== false) activity('waiting');
      const parsed = codexQuestionsSchema.safeParse(p.questions);
      if (questions && parsed.success && frame.id != null && typeof p.itemId === 'string') {
        items.tool(p.itemId, 'AskUserQuestion', { provider: 'codex', questions: parsed.data });
        questions.open(frame.id, p.itemId, parsed.data, p.isBlocking !== false);
      }
      return;
    }
    if (!thread || p?.threadId !== thread) {
      if (p?.threadId && (frame.method === 'turn/completed' || frame.method === 'thread/closed'))
        items.endAgent(p.threadId);
      return;
    }
    if (bound !== thread && ['turn/started', 'thread/goal/updated'].includes(frame.method)) {
      bind(thread);
      bound = thread;
    }
    switch (frame.method) {
      case 'thread/status/changed':
        if (p.status?.type === 'active')
          activity(p.status.activeFlags?.length ? 'waiting' : 'working');
        else if (p.status?.type === 'idle') activity('idle');
        break;
      case 'turn/started':
        if (hasPlan) emit({ type: 'codex.plan', steps: [] });
        hasPlan = false;
        timings?.begin(thread, p.turn.id);
        items = new CodexItems(emit, items.activity);
        users.clear();
        if (compact && !compact.turnId) compact.turnId = p.turn.id;
        activity('working');
        break;
      case 'turn/plan/updated': {
        const plan = codexPlanStepsSchema.safeParse(p.plan);
        if (plan.success) {
          hasPlan = plan.data.length > 0;
          emit({ type: 'codex.plan', steps: plan.data });
        }
        break;
      }
      case 'turn/completed':
        if (compact?.turnId && compact.turnId === p.turn?.id) {
          if (p.turn.status === 'completed')
            reportCompact?.(compact.messageId, rolloutPath, {
              threadId: thread,
              turnId: p.turn.id,
              durationMs: p.turn.durationMs,
              ...(timings && { collectTimings: timings.collector() }),
            });
          compact = undefined;
        }
        if (p.turn?.error?.message) emit({ type: 'native.notice', text: p.turn.error.message });
        activity('idle');
        break;
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'item/permissions/requestApproval':
        activity('waiting');
        break;
      case 'item/started':
      case 'item/completed': {
        const item = p.item,
          done = frame.method === 'item/completed';
        if (item.type === 'userMessage') {
          if (users.has(item.id)) break;
          if (typeof item.clientId === 'string' && received?.(item.clientId)) {
            users.add(item.id);
            break;
          }
          const text = item.content
            .map(
              (v: { text?: string; name?: string; path?: string }) =>
                v.text ?? v.path ?? v.name ?? '',
            )
            .filter(Boolean)
            .join('\n');
          if (text) {
            users.add(item.id);
            emit({
              type: 'message.user',
              messageId: randomUUID(),
              codexItemId: item.id,
              scenario: 'chat',
              text,
            });
          }
        } else if (item.type === 'contextCompaction') {
          if (compact && !compact.turnId) compact.turnId = p.turnId;
          if (done) {
            emit({
              type: 'native.compact',
              trigger: 'terminal',
              previousTokens: (boundary ? boundary.before : lastContext) ?? null,
            });
            boundary = undefined;
          } else {
            boundary ??= { before: lastContext };
            emit({ type: 'native.notice', text: 'compacting' });
          }
        } else items.item(item, done);
        break;
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
      case 'item/reasoning/summaryTextDelta':
        items.delta(
          p.itemId,
          frame.method.includes('reasoning') ? 'thinking.delta' : 'text.delta',
          p.delta,
        );
        break;
      case 'item/commandExecution/outputDelta':
        items.output(p.itemId, p.delta);
        break;
      case 'thread/name/updated': {
        const title = codexTitle(p.threadName);
        if (title) emit({ type: 'native.title', title });
        break;
      }
      case 'thread/goal/updated': {
        const parsed = codexGoalSchema.safeParse(p.goal);
        if (!parsed.success) break;
        const next = p.goal.status + '\n' + p.goal.objective;
        if (next !== goal)
          emit({
            type: 'native.notice',
            text: describeCodexGoal(parsed.data),
            codexGoal: parsed.data,
          });
        goal = next;
        break;
      }
      case 'thread/goal/cleared':
        goal = undefined;
        emit({ type: 'native.notice', text: describeCodexGoal(null), codexGoal: null });
        break;
      case 'thread/tokenUsage/updated': {
        const total = codexTokensSchema.safeParse(p.tokenUsage?.total);
        const last = codexTokensSchema.safeParse(p.tokenUsage?.last);
        if (total.success && last.success) {
          const timing =
            lastTotal === total.data.totalTokens ? undefined : timings?.take(last.data);
          emit({
            type: 'codex.usage',
            model,
            threadId: thread,
            total: total.data,
            last: last.data,
            ...(lastTotal === total.data.totalTokens
              ? { contextOnly: true }
              : {
                  promptId: compact && compact.turnId === p.turnId ? compact.messageId : undefined,
                  durationMs: timing?.durationMs,
                  ttftMs: timing?.ttftMs,
                }),
            window: p.tokenUsage.modelContextWindow ?? null,
          });
          lastTotal = total.data.totalTokens;
          lastContext = last.data.totalTokens;
        }
        break;
      }
    }
  };
}
