import { CodexItems, type CodexItem } from './codex-items.ts';
import { configuredPermissions, memoryPreference } from './codex-account.ts';
import { codexTitle, compactedCodexUsage, titlePrompt } from './codex-session-info.ts';
import { spawn } from 'node:child_process';
import { DomainError } from './errors.ts';
import { createInterface } from 'node:readline';
import {
  codexTokensSchema,
  codexGoalSchema,
  describeCodexGoal,
  parseGoalAction,
  type GoalAction,
  resolveCodexPermissions,
  type CodexConfig,
  type CodexChoice,
  type CodexTokens,
  type EventPayload,
} from '@cc-desk-tunnel/protocol';
import type { codexTerminal } from './codex-terminal.ts';

type Runtime = Pick<ReturnType<typeof codexTerminal>, 'args' | 'file' | 'cwd' | 'env'> & {
  instructions?: string;
};
interface Chat {
  runtime: Runtime;
  compact?: boolean;
  generateTitle?: boolean;
  previousReading?: Extract<EventPayload, { type: 'codex.usage' }>;
  choice?: CodexChoice;
  thread?: string;
  message: string;
  skills?: { name: string; path: string }[];
  messageId: string;
  signal: AbortSignal;
  bind: (id: string) => void;
  usage: (tokens: CodexTokens) => void;
  emit: (event: EventPayload) => void;
  approve: (id: string, reason: string) => Promise<boolean>;
  goalControls?: {
    goal?: (action: GoalAction, messageId: string) => void;
    steer?: (text: string, messageId: string) => void;
  };
  hasQueuedInput?: () => boolean;
}
const print = (value: unknown) =>
  (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).slice(0, 24000);

// One app-server per active turn. The durable Codex thread ID belongs to the Desk session.
export async function runCodexChat(chat: Chat): Promise<'completed' | 'cancelled'> {
  const { runtime, signal, emit } = chat;
  if (signal.aborted) return 'cancelled';
  const initialGoal = parseGoalAction(chat.message);
  if (initialGoal && initialGoal.kind !== 'set' && !chat.thread) {
    if (initialGoal.kind === 'resume' || initialGoal.kind === 'pause')
      throw Error('当前会话没有目标。');
    emit({ type: 'native.notice', text: '当前会话没有目标。', codexGoal: null });
    emit({ type: 'message.delivery', messageId: chat.messageId, status: 'received' });
    return 'completed';
  }
  const child = spawn(runtime.file, [...runtime.args, 'app-server'], {
    cwd: runtime.cwd,
    env: runtime.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const write = (frame: unknown) => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded)
      child.stdin.write(JSON.stringify(frame) + '\n');
  };
  let config: Partial<CodexConfig> & { features?: { memories?: boolean } } = {};
  let model: string | undefined;
  let memoryDefault = false;
  // Time observed on the VPS between usage events, excluding tool execution and approval waits.
  let startedAt: number | null = null,
    elapsed = 0,
    firstText: number | undefined;
  let previousTotal: number | undefined,
    previousContext: number | undefined,
    previousWindow: number | null | undefined;
  let rolloutPath: string | undefined,
    sawCompact = false,
    contextAfterCompact = false;
  let title = '',
    completed = false;
  function publishTitle(raw: unknown) {
    const next = codexTitle(raw);
    if (next && next !== title) {
      title = next;
      emit({ type: 'native.title', title });
    }
  }
  const runningTools = new Set<string>();
  const activeMs = () => elapsed + (startedAt === null ? 0 : performance.now() - startedAt);

  const pending = new Map<number, { method: string; timer: ReturnType<typeof setTimeout> }>();
  let seq = 0,
    thread = chat.thread,
    turn: string | undefined,
    failure: Error | undefined;
  const abortWith = (error: Error) => {
    failure = error;
    child.kill();
  };
  child.on('error', () => abortWith(new Error('无法启动 VPS 上的 Codex CLI。')));
  child.stdin.on('error', () => abortWith(new Error('Codex CLI 的连接已结束。')));
  const request = (method: string, params: unknown) => {
    const id = ++seq;
    pending.set(id, {
      method,
      timer: setTimeout(
        () => {
          if (method !== 'turn/steer') return abortWith(new Error('Codex CLI 没有响应 ' + method));
          pending.delete(id);
          const messageId = steers.get(id);
          steers.delete(id);
          if (messageId) emit({ type: 'message.delivery', messageId, status: 'unconfirmed' });
        },
        method === 'thread/sample' ? 12000 : 30000,
      ),
    });
    write({ id, method, params });
    return id;
  };
  const goalRequests = new Map<number, { action: GoalAction; messageId: string }>();
  const steers = new Map<number, string>();
  function steer(text: string, messageId: string) {
    if (!turn || !thread || completed || signal.aborted || chat.compact)
      throw new DomainError(
        'turn_unavailable',
        '当前轮次尚未就绪或已结束，可以按 Enter 将消息排队。',
      );
    if (steers.size >= 32) throw new DomainError('input_busy', '已有较多补充消息等待确认。');
    const id = request('turn/steer', {
      threadId: thread,
      expectedTurnId: turn,
      clientUserMessageId: messageId,
      input: [{ type: 'text', text }],
    });
    steers.set(id, messageId);
  }
  let goalActive = false,
    betweenGoalTurns = false,
    previousGoal: string | undefined;
  function publishGoal(raw: unknown) {
    const goal = codexGoalSchema.nullable().parse(raw);
    goalActive = goal?.status === 'active';
    const key = JSON.stringify(goal);
    if (key === previousGoal) return;
    previousGoal = key;
    emit({
      type: 'native.notice',
      text: describeCodexGoal(goal),
      codexGoal: goal,
    });
  }
  function goalRequest(action: GoalAction, messageId: string) {
    if (!thread || signal.aborted) throw Error('目标控制尚未就绪。');
    const method = action.kind === 'clear' || action.kind === 'get' ? action.kind : 'set';
    const id = request('thread/goal/' + method, {
      threadId: thread,
      ...(method !== 'get' && { origin: 'user' }),
      ...(method === 'set' && { status: action.kind === 'pause' ? 'paused' : 'active' }),
      ...(action.kind === 'set' && { objective: action.objective }),
    });
    goalRequests.set(id, { action, messageId });
  }
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (completed) {
      child.kill();
      return;
    }
    if (thread && turn) {
      request('turn/interrupt', { threadId: thread, turnId: turn });
      stopTimer = setTimeout(() => child.kill(), 2000);
    } else child.kill();
  };
  signal.addEventListener('abort', stop, { once: true });
  const items = new CodexItems(emit);
  const item = (i: CodexItem, done: boolean) => {
    if (i.type === 'contextCompaction') {
      if (done) {
        sawCompact = true;
        contextAfterCompact = false;
        emit({
          type: 'native.compact',
          trigger: chat.compact ? 'manual' : 'auto',
          previousTokens: null,
        });
      }
      return;
    }
    if (['agentMessage', 'plan', 'reasoning', 'userMessage'].includes(i.type)) {
      items.item(i, done);
      return;
    }
    if (!done && !runningTools.size) {
      elapsed = activeMs();
      startedAt = null;
    }
    if (!done) runningTools.add(i.id);
    if (done && runningTools.delete(i.id) && !runningTools.size) startedAt = performance.now();
    items.item(i, done);
  };
  request('initialize', {
    clientInfo: { name: 'codex_desk_tunnel', version: '1' },
    capabilities: { experimentalApi: true },
  });
  try {
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.method && frame.id != null) {
        const p = frame.params ?? {};
        if (
          p.threadId === thread &&
          (!turn || !p.turnId || p.turnId === turn) &&
          ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(
            frame.method,
          )
        ) {
          const command = frame.method === 'item/commandExecution/requestApproval';
          items.tool(
            p.itemId,
            command ? 'Shell' : '文件修改',
            p.command ?? p.grantRoot ?? p.reason,
          );
          const reason = print(
            [p.reason, p.command ?? p.grantRoot].filter(Boolean).join('\n'),
          ).slice(0, 4000);
          void chat
            .approve(p.itemId, reason)
            .then((ok) =>
              write({
                id: frame.id,
                result: { decision: ok && !signal.aborted ? 'accept' : 'decline' },
              }),
            )
            .catch(() => write({ id: frame.id, result: { decision: 'decline' } }));
        } else if (frame.method === 'item/permissions/requestApproval')
          write({ id: frame.id, result: { permissions: {}, scope: 'turn' } });
        else
          write({
            id: frame.id,
            error: { code: -32601, message: 'Unsupported interactive request' },
          });
        continue;
      }
      if (frame.id != null) {
        const sent = pending.get(frame.id);
        if (!sent) continue;
        clearTimeout(sent.timer);
        pending.delete(frame.id);
        const steered = steers.get(frame.id);
        if (steered) {
          steers.delete(frame.id);
          emit({
            type: 'message.delivery',
            messageId: steered,
            status: frame.error ? 'not_sent' : 'received',
          });
          if (frame.error)
            emit({
              type: 'native.notice',
              text: '即时补充未送达：' + print(frame.error.message).slice(0, 600),
            });
          continue;
        }
        const goalRequestSent = goalRequests.get(frame.id);
        if (goalRequestSent) {
          goalRequests.delete(frame.id);
          const { action, messageId } = goalRequestSent;
          if (frame.error) {
            const message = '目标操作失败：' + print(frame.error.message).slice(0, 600);
            if (messageId === chat.messageId) throw Error(message);
            emit({ type: 'native.notice', text: message });
          } else {
            publishGoal(action.kind === 'clear' ? null : frame.result.goal);
            emit({ type: 'message.delivery', messageId, status: 'received' });
          }
          // A read-only operation never owns an automatic continuation. A
          // running goal keeps this app-server until Codex ends or pauses it.
          if (messageId === chat.messageId && initialGoal?.kind === 'get') return 'completed';
          if ((initialGoal || betweenGoalTurns) && !goalActive && !turn && !goalRequests.size)
            return 'completed';
          continue;
        }
        if (sent.method === 'thread/sample') {
          if (!frame.error && frame.result?.sourceTurnId === turn) publishTitle(frame.result.text);
          return 'completed';
        }
        if (frame.error)
          throw new Error(sent.method + ' 请求失败：' + print(frame.error.message).slice(0, 600));
        const result = frame.result;
        const open = () => {
          const permissions = resolveCodexPermissions(config, chat.choice?.approval);
          request(thread ? 'thread/resume' : 'thread/start', {
            ...(thread ? { threadId: thread, excludeTurns: true } : {}),
            cwd: runtime.cwd,
            developerInstructions: runtime.instructions,
            model: chat.choice?.model ?? config.model ?? undefined,
            config: {
              ...(memoryDefault && { 'features.memories': true }),
              ...(config.model_auto_compact_token_limit && {
                model_auto_compact_token_limit: config.model_auto_compact_token_limit,
              }),
            },
            sandbox: permissions.sandbox_mode,
            approvalPolicy: permissions.approval_policy,
            approvalsReviewer: permissions.approvals_reviewer,
          });
        };
        switch (sent.method) {
          case 'initialize':
            write({ method: 'initialized' });
            request('config/read', { includeLayers: false });
            break;
          case 'config/read':
            config = configuredPermissions(result);
            memoryDefault = memoryPreference(result) === null;
            if (initialGoal && ['get', 'clear', 'pause'].includes(initialGoal.kind))
              goalRequest(initialGoal, chat.messageId);
            else if (thread || initialGoal) open();
            else
              request('thread/list', {
                cwd: runtime.cwd,
                limit: 1,
                sourceKinds: ['cli', 'appServer', 'exec'],
                sortKey: 'updated_at',
              });
            break;
          case 'thread/list': {
            const prior = result.data.find((v: { cwd: string }) => v.cwd === runtime.cwd);
            thread = prior?.id;
            open();
            break;
          }
          case 'thread/start':
          case 'thread/resume':
            model = result.model ?? chat.choice?.model ?? config.model ?? undefined;
            thread = result.thread.id;
            if (!thread || !/^[a-f0-9-]{36}$/i.test(thread))
              throw new Error('Codex 返回的会话 ID 无效。');
            chat.bind(thread);
            if (chat.goalControls) {
              chat.goalControls.goal = goalRequest;
              chat.goalControls.steer = steer;
            }
            rolloutPath = result.thread.path;
            publishTitle(result.thread.name);
            if (chat.previousReading?.threadId === thread) {
              previousTotal = chat.previousReading.total.totalTokens;
              previousContext = chat.previousReading.last.totalTokens;
              previousWindow = chat.previousReading.window;
            }
            if (initialGoal) {
              goalRequest(initialGoal, chat.messageId);
              break;
            }
            if (chat.compact) {
              request('thread/compact/start', { threadId: thread });
              break;
            }
            startedAt = performance.now();
            request('turn/start', {
              threadId: thread,
              serviceTierForTurn: chat.choice?.serviceTier ?? undefined,
              effort:
                chat.choice?.effort ??
                (chat.choice?.model && chat.choice.model !== config.model
                  ? undefined
                  : config.model_reasoning_effort) ??
                undefined,
              input: [
                { type: 'text', text: chat.message },
                ...(chat.skills ?? []).map(({ name, path }) => ({ type: 'skill', name, path })),
              ],
              clientUserMessageId: chat.messageId,
            });
            break;
          case 'thread/compact/start':
            emit({ type: 'message.delivery', messageId: chat.messageId, status: 'received' });
            break;
          case 'turn/start':
            turn = result.turn.id;
            emit({ type: 'message.delivery', messageId: chat.messageId, status: 'received' });
            break;
        }
        continue;
      }
      const p = frame.params;
      if (!p || !thread || p.threadId !== thread || (turn && p.turnId && p.turnId !== turn))
        continue;
      switch (frame.method) {
        case 'thread/goal/updated':
          publishGoal(p.goal);
          if (betweenGoalTurns && !turn && !goalActive && !goalRequests.size) return 'completed';
          break;
        case 'thread/goal/cleared':
          publishGoal(null);
          if (betweenGoalTurns && !turn && !goalRequests.size) return 'completed';
          break;
        case 'thread/name/updated':
          publishTitle(p.threadName);
          break;
        case 'turn/started':
          betweenGoalTurns = false;
          startedAt ??= performance.now();
          turn = p.turn.id;
          break;
        case 'item/started':
        case 'item/completed':
          item(p.item, frame.method === 'item/completed');
          break;
        case 'item/agentMessage/delta':
        case 'item/plan/delta':
        case 'item/reasoning/summaryTextDelta':
          if (p.delta && startedAt !== null) firstText ??= Math.round(activeMs());
          items.delta(
            p.itemId,
            frame.method.includes('reasoning') ? 'thinking.delta' : 'text.delta',
            p.delta,
          );
          break;
        case 'item/commandExecution/outputDelta':
          items.output(p.itemId, p.delta);
          break;
        case 'model/rerouted':
          if (typeof p.toModel === 'string') model = p.toModel;
          break;
        case 'thread/tokenUsage/updated': {
          const value = codexTokensSchema.safeParse(p.tokenUsage?.total);
          if (value.success) {
            chat.usage(value.data);
            const last = codexTokensSchema.safeParse(p.tokenUsage.last);
            const window = p.tokenUsage.modelContextWindow ?? null;
            const contextOnly = previousTotal === value.data.totalTokens;
            if (
              last.success &&
              (!contextOnly ||
                (sawCompact && !contextAfterCompact) ||
                previousContext !== last.data.totalTokens ||
                previousWindow !== window)
            ) {
              emit({
                type: 'codex.usage',
                ...(contextOnly
                  ? { contextOnly: true as const }
                  : {
                      promptId: chat.messageId,
                      durationMs: Math.round(activeMs()),
                      ttftMs: firstText,
                    }),
                model,
                threadId: thread,
                total: value.data,
                last: last.data,
                window,
              });
              previousTotal = value.data.totalTokens;
              previousContext = last.data.totalTokens;
              previousWindow = window;
              if (sawCompact) contextAfterCompact = true;
              if (!contextOnly) {
                elapsed = 0;
                firstText = undefined;
                startedAt = runningTools.size ? null : performance.now();
              }
            }
          }
          break;
        }
        case 'turn/completed':
          if (turn && p.turn.id !== turn) break;
          turn = undefined;
          if (signal.aborted || p.turn.status === 'interrupted') return 'cancelled';
          if (p.turn.status !== 'completed')
            throw new Error(
              print(p.turn.error?.message || 'Codex 未能完成本轮对话。').slice(0, 600),
            );
          if (sawCompact && !contextAfterCompact) {
            const reading = await compactedCodexUsage(rolloutPath);
            if (
              reading &&
              (previousTotal === undefined || reading.total.totalTokens === previousTotal)
            )
              emit({ type: 'codex.usage', threadId: thread, model, contextOnly: true, ...reading });
          }
          if (!chat.compact && ((goalActive && !chat.hasQueuedInput?.()) || goalRequests.size)) {
            betweenGoalTurns = true;
            turn = undefined;
            startedAt = null;
            break;
          }
          completed = true;
          if (chat.generateTitle && !initialGoal && !chat.compact && !title && !signal.aborted) {
            turn = p.turn.id;
            request('thread/sample', {
              threadId: thread,
              expectedTurnId: turn,
              disableMcp: true,
              prompt: titlePrompt,
            });
            break;
          }
          return 'completed';
      }
    }
    if (completed) return 'completed';
    if (signal.aborted) return 'cancelled';
    throw failure ?? new Error('Codex 在本轮完成前断开了连接。');
  } finally {
    if (chat.goalControls) {
      delete chat.goalControls.goal;
      delete chat.goalControls.steer;
    }
    for (const messageId of steers.values())
      emit({ type: 'message.delivery', messageId, status: 'unconfirmed' });
    signal.removeEventListener('abort', stop);
    clearTimeout(stopTimer);
    for (const sent of pending.values()) clearTimeout(sent.timer);
    lines.close();
    child.stdin.end();
    child.kill();
  }
}
