import { CodexItems, type CodexItem } from './codex-items.ts';
import {
  configuredPermissions,
  memoryPreference,
  needsTaskPlanDefault,
  taskPlanSetting,
} from './codex-account.ts';
import { codexTitle, readCodexCompaction, titlePrompt } from './codex-session-info.ts';
import { CodexRequestTimings, spawnTimedCodex } from './codex-request-timing.ts';
import { DomainError } from './errors.ts';
import { createInterface } from 'node:readline';
import {
  codexTokensSchema,
  codexGoalSchema,
  codexPlanStepsSchema,
  codexQuestionsSchema,
  describeCodexGoal,
  parseGoalAction,
  type GoalAction,
  resolveCodexPermissions,
  skillMention,
  type CodexConfig,
  type CodexChoice,
  type CodexTokens,
  type TurnStats,
  type EventPayload,
} from '@cc-desk-tunnel/protocol';
import type { codexTerminal } from './codex-terminal.ts';
import {
  nativeQuestionResponse,
  questionFeature,
  type AskCodexQuestion,
} from './codex-questions.ts';
import { startCodexQuestionTool } from './codex-question-mcp.ts';

type Runtime = Pick<ReturnType<typeof codexTerminal>, 'args' | 'file' | 'cwd' | 'env'> & {
  instructions?: string;
};
// Only buffer text until the thread (and any mentioned skills) is ready for its native queue.
export interface CodexInbox {
  unsent: Map<string, string>;
  awaiting: Map<string, string | null>; // Desk message ID -> acknowledged Codex queue ID
  flush?: () => void;
}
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
  ask?: AskCodexQuestion;
  waiting?: (background: boolean) => void;
  goalControls?: {
    goal?: (action: GoalAction, messageId: string) => void;
    steer?: (text: string, messageId: string) => void;
  };
  inbox?: CodexInbox;
  reportTurn?: (messageId: string, partial: boolean, compactStats?: TurnStats) => void;
}
const print = (value: unknown) =>
  (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).slice(0, 24000);

// Keep the app-server that owns the native tasks alive across turns and their completion messages.
export async function runCodexChat(chat: Chat): Promise<'completed' | 'cancelled'> {
  const { runtime, signal, emit, inbox } = chat;
  let promptId = chat.messageId;
  if (signal.aborted) return 'cancelled';
  const initialGoal = parseGoalAction(chat.message);
  if (initialGoal && initialGoal.kind !== 'set' && !chat.thread) {
    if (initialGoal.kind === 'resume' || initialGoal.kind === 'pause')
      throw Error('当前会话没有目标。');
    emit({ type: 'native.notice', text: '当前会话没有目标。', codexGoal: null });
    emit({ type: 'message.delivery', messageId: chat.messageId, status: 'received' });
    return 'completed';
  }
  const timings = new CodexRequestTimings();
  const ask = chat.ask;
  const tool =
    ask && !chat.compact
      ? await startCodexQuestionTool(
          (id, questions, blocking, request) =>
            ask(id, questions, blocking, AbortSignal.any([request, signal])),
          emit,
        )
      : undefined;
  if (signal.aborted) {
    tool?.close();
    return 'cancelled';
  }
  let child: ReturnType<typeof spawnTimedCodex>;
  try {
    child = spawnTimedCodex(
      tool ? { ...runtime, args: [...runtime.args, ...tool.args] } : runtime,
      timings,
    );
  } catch (error) {
    tool?.close();
    throw error;
  }
  const lines = createInterface({ input: child.stdout });
  const write = (frame: unknown) => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded)
      child.stdin.write(JSON.stringify(frame) + '\n');
  };
  let config: Partial<CodexConfig> & { features?: { memories?: boolean } } = {};
  let model: string | undefined;
  let memoryDefault = false;
  let taskPlanDefault = false;
  let questionDefault = false;
  // Time observed on the VPS between usage events, excluding tool execution and approval waits.
  let startedAt: number | null = null,
    elapsed = 0,
    firstText: number | undefined;
  let previousTotal: number | undefined,
    previousContext: number | undefined,
    previousWindow: number | null | undefined;
  let rolloutPath: string | undefined,
    compactStartedAt: number | undefined,
    boundary: { before?: number } | undefined,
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

  const pending = new Map<
    number,
    { method: string; messageId?: string; timer: ReturnType<typeof setTimeout> }
  >();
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
  const request = (method: string, params: unknown, messageId?: string) => {
    const id = ++seq;
    pending.set(id, {
      method,
      messageId,
      timer: setTimeout(
        () => {
          if (method === 'turn/steer' && messageId) {
            pending.delete(id);
            emit({ type: 'message.delivery', messageId, status: 'unconfirmed' });
          } else abortWith(new Error('Codex CLI 没有响应 ' + method));
        },
        method === 'thread/sample' ? 12000 : 30000,
      ),
    });
    write({ id, method, params });
    return id;
  };
  if (chat.goalControls)
    chat.goalControls.steer = (text, messageId) => {
      if (
        !thread ||
        !turn ||
        (chat.compact && promptId === chat.messageId) ||
        signal.aborted ||
        !child.stdin.writable
      )
        throw new DomainError('turn_unavailable', '当前轮次暂时无法接收即时补充，请稍后重试。');
      if ([...pending.values()].filter((p) => p.method === 'turn/steer').length >= 32)
        throw new DomainError('input_busy', '已有较多即时补充等待确认，请稍后发送。');
      request(
        'turn/steer',
        {
          threadId: thread,
          expectedTurnId: turn,
          clientUserMessageId: messageId,
          input: [{ type: 'text', text }],
        },
        messageId,
      );
    };
  const goalRequests = new Map<number, { action: GoalAction; messageId: string }>();
  const hasInput = () => !!(inbox?.unsent.size || inbox?.awaiting.size);
  let skills: { name: string; path: string; enabled: boolean }[] | undefined;
  function flushInput() {
    if (!inbox || !thread || signal.aborted) return;
    for (const [messageId, text] of inbox.unsent) {
      if (text.includes('[$') && !skills) {
        if (![...pending.values()].some((p) => p.method === 'skills/list'))
          request('skills/list', { cwds: [runtime.cwd] });
        break;
      }
      const mentions = skills?.filter((s) => s.enabled && text.includes(skillMention(s))) ?? [];
      request(
        'thread/queue/add',
        {
          threadId: thread,
          clientUserMessageId: messageId,
          input: [
            { type: 'text', text },
            ...mentions.map(({ name, path }) => ({ type: 'skill', name, path })),
          ],
        },
        messageId,
      );
      inbox.unsent.delete(messageId);
      inbox.awaiting.set(messageId, null);
    }
  }
  function readyForInput() {
    if (inbox) inbox.flush = flushInput;
    flushInput();
  }
  let sampledTurn: string | undefined;
  let titleRequested = false;
  let hasPlan = false;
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
  let cleaningBackground = false;
  const items = new CodexItems(emit);
  const nativeQuestions = new Map<string | number, AbortController>();
  const stop = () => {
    for (const question of nativeQuestions.values()) question.abort();
    stopTimer ??= setTimeout(() => child.kill(), 2000);
    // Delete our waiting submissions before interrupting. Codex retains them across interrupts.
    if (inbox?.awaiting.size) {
      for (const [messageId, queuedSubmissionId] of inbox.awaiting) {
        if (!queuedSubmissionId) continue;
        request('thread/queue/delete', { threadId: thread, queuedSubmissionId }, messageId);
        inbox.awaiting.set(messageId, null);
      }
      return;
    }
    if (thread && items.activity.shells.size && !cleaningBackground) {
      cleaningBackground = true;
      request('thread/backgroundTerminals/clean', { threadId: thread });
    }
    if (thread && turn) request('turn/interrupt', { threadId: thread, turnId: turn });
    else if (!cleaningBackground) child.kill();
  };
  signal.addEventListener('abort', stop, { once: true });
  const hasTasks = () => items.activity.shells.size > 0 || items.activity.agents.size > 0;
  let hadBackground = false;
  let nativeActive = false;
  let waiting = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastCompletedTurn: string | undefined;
  function setWaiting(value: boolean) {
    if (waiting !== value) chat.waiting?.(value);
    waiting = value;
  }
  const idle = () =>
    !!thread &&
    completed &&
    !turn &&
    !nativeActive &&
    !nativeQuestions.size &&
    !hasInput() &&
    !sampledTurn &&
    !goalActive &&
    !goalRequests.size &&
    !signal.aborted;
  function settleIdle() {
    if (!idle()) return false;
    if (hasTasks()) {
      setWaiting(true);
      return false;
    }
    if (
      chat.generateTitle &&
      !titleRequested &&
      !initialGoal &&
      !chat.compact &&
      !title &&
      lastCompletedTurn
    ) {
      titleRequested = true;
      sampledTurn = lastCompletedTurn;
      request('thread/sample', {
        threadId: thread,
        expectedTurnId: sampledTurn,
        disableMcp: true,
        prompt: titlePrompt,
      });
      return false;
    }
    if (!hadBackground) return true;
    // Drain native notifications after the last task. Only Codex can start a task-triggered turn.
    settleTimer ??= setTimeout(() => {
      settleTimer = undefined;
      if (idle() && !hasTasks()) lines.close();
    }, 1000);
    return false;
  }
  const item = (i: CodexItem, done: boolean) => {
    if (i.type === 'contextCompaction') {
      if (done) {
        sawCompact = true;
        contextAfterCompact = false;
        emit({
          type: 'native.compact',
          trigger: chat.compact ? 'manual' : 'auto',
          previousTokens: (boundary ? boundary.before : previousContext) ?? null,
        });
        boundary = undefined;
      } else {
        compactStartedAt ??= performance.now();
        boundary ??= { before: previousContext };
        emit({ type: 'native.notice', text: 'compacting' });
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
        const here = !!thread && p.threadId === thread && (!turn || !p.turnId || p.turnId === turn);
        if (
          (p.threadId === thread || items.activity.agents.has(p.threadId)) &&
          frame.method === 'item/tool/requestUserInput' &&
          chat.ask &&
          typeof p.itemId === 'string'
        ) {
          const questions = codexQuestionsSchema.safeParse(p.questions);
          if (!questions.success || signal.aborted) {
            write({ id: frame.id, result: { answers: {} } });
            continue;
          }
          const lifetime = new AbortController();
          nativeQuestions.set(frame.id, lifetime);
          items.tool(p.itemId, 'AskUserQuestion', { provider: 'codex', questions: questions.data });
          void chat
            .ask(p.itemId, questions.data, p.isBlocking !== false, lifetime.signal)
            .catch(() => undefined)
            .then((reply) => {
              if (signal.aborted || lifetime.signal.aborted) return;
              write({ id: frame.id, result: nativeQuestionResponse(questions.data, reply) });
            });
        } else if (
          here &&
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
        if (sent.method === 'turn/steer') {
          emit({
            type: 'message.delivery',
            messageId: sent.messageId!,
            status: frame.error ? 'not_sent' : 'received',
          });
          if (frame.error && !signal.aborted)
            emit({
              type: 'native.notice',
              text: '即时补充未送达：' + print(frame.error.message).slice(0, 600),
            });
          continue;
        }
        if (sent.method === 'thread/queue/add' || sent.method === 'thread/queue/delete') {
          const messageId = sent.messageId!;
          if (sent.method === 'thread/queue/add' && !frame.error) {
            if (inbox?.awaiting.has(messageId)) {
              inbox.awaiting.set(messageId, frame.result.queuedSubmission.id);
              emit({ type: 'message.delivery', messageId, status: 'queued' });
            }
          } else if (inbox?.awaiting.delete(messageId)) {
            const uncertain = sent.method === 'thread/queue/delete' && frame.error;
            emit({
              type: 'message.delivery',
              messageId,
              status: uncertain ? 'unconfirmed' : 'not_sent',
            });
            if (frame.error && !signal.aborted)
              emit({
                type: 'native.notice',
                text: 'Codex 未接收追加消息：' + print(frame.error.message).slice(0, 600),
              });
          }
          if (signal.aborted) stop();
          else if (settleIdle()) return 'completed';
          continue;
        }
        if (sent.method === 'skills/list') {
          skills =
            frame.result?.data?.flatMap((entry: { skills: typeof skills }) => entry.skills ?? []) ??
            [];
          flushInput();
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
          if (messageId === chat.messageId) {
            readyForInput();
            if (initialGoal?.kind === 'get' && !hasInput()) return 'completed';
          }
          if (
            (initialGoal || betweenGoalTurns) &&
            !goalActive &&
            !turn &&
            !goalRequests.size &&
            !hasInput() &&
            (!completed || settleIdle())
          )
            return 'completed';
          continue;
        }
        if (sent.method === 'thread/sample') {
          if (!frame.error && frame.result?.sourceTurnId === sampledTurn)
            publishTitle(frame.result.text);
          sampledTurn = undefined;
          if (settleIdle()) return 'completed';
          continue;
        }
        if (sent.method === 'thread/backgroundTerminals/clean') {
          if (!turn) child.kill();
          continue;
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
              ...(taskPlanDefault && { [taskPlanSetting]: true }),
              ...(questionDefault && { [questionFeature]: true }),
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
            request('config/read', { includeLayers: false, cwd: runtime.cwd });
            break;
          case 'config/read':
            config = configuredPermissions(result);
            memoryDefault = memoryPreference(result) === null;
            taskPlanDefault = needsTaskPlanDefault(result);
            questionDefault = !!chat.ask && !Object.hasOwn(result.origins ?? {}, questionFeature);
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
            if (chat.goalControls) chat.goalControls.goal = goalRequest;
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
            readyForInput();
            emit({ type: 'message.delivery', messageId: chat.messageId, status: 'received' });
            break;
          case 'turn/start':
            turn = result.turn.id;
            readyForInput();
            emit({ type: 'message.delivery', messageId: chat.messageId, status: 'received' });
            break;
        }
        continue;
      }
      const p = frame.params;
      if (!p || !thread) continue;
      if (frame.method === 'serverRequest/resolved' && nativeQuestions.has(p.requestId)) {
        nativeQuestions.get(p.requestId)?.abort();
        nativeQuestions.delete(p.requestId);
        if (settleIdle()) return 'completed';
        continue;
      }
      if (p.threadId !== thread) {
        if (
          items.activity.agents.has(p.threadId) &&
          (frame.method === 'turn/completed' ||
            frame.method === 'thread/closed' ||
            (frame.method === 'thread/status/changed' && p.status?.type === 'systemError'))
        ) {
          items.endAgent(p.threadId);
          if (settleIdle()) return 'completed';
        }
        continue;
      }
      const oldShellExit =
        frame.method === 'item/completed' &&
        p.item?.type === 'commandExecution' &&
        items.activity.shells.has(p.item.id);
      const oldShellOutput =
        frame.method === 'item/commandExecution/outputDelta' && items.activity.shells.has(p.itemId);
      if (turn && p.turnId && p.turnId !== turn && !oldShellExit && !oldShellOutput) continue;
      switch (frame.method) {
        case 'thread/status/changed':
          nativeActive = p.status?.type === 'active';
          if (settleIdle()) return 'completed';
          break;
        case 'thread/goal/updated':
          publishGoal(p.goal);
          if (betweenGoalTurns && settleIdle()) return 'completed';
          break;
        case 'thread/goal/cleared':
          publishGoal(null);
          if (betweenGoalTurns && settleIdle()) return 'completed';
          break;
        case 'thread/name/updated':
          publishTitle(p.threadName);
          break;
        case 'turn/started':
          clearTimeout(settleTimer);
          settleTimer = undefined;
          setWaiting(false);
          if (hasPlan) emit({ type: 'codex.plan', steps: [] });
          hasPlan = false;
          timings.begin(thread, p.turn.id);
          completed = false;
          betweenGoalTurns = false;
          startedAt ??= performance.now();
          turn = p.turn.id;
          break;
        case 'turn/plan/updated': {
          const plan = codexPlanStepsSchema.safeParse(p.plan);
          if (plan.success) {
            hasPlan = plan.data.length > 0;
            emit({ type: 'codex.plan', steps: plan.data });
          }
          break;
        }
        case 'item/started':
        case 'item/completed': {
          if (p.item.type === 'userMessage' && inbox?.awaiting.delete(p.item.clientId)) {
            promptId = p.item.clientId;
            emit({ type: 'message.delivery', messageId: promptId, status: 'received' });
            if (signal.aborted) stop();
          }
          const done = frame.method === 'item/completed';
          item(p.item, done);
          if (settleIdle()) return 'completed';
          break;
        }
        case 'item/reasoning/textDelta':
          if (p.delta && startedAt !== null) firstText ??= Math.round(activeMs());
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
              const timing = contextOnly ? undefined : timings.take(last.data);
              emit({
                type: 'codex.usage',
                ...(contextOnly
                  ? { contextOnly: true as const }
                  : {
                      promptId,
                      durationMs: timing?.durationMs ?? Math.round(activeMs()),
                      ttftMs: timing?.ttftMs ?? firstText,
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
        case 'turn/completed': {
          if (turn && p.turn.id !== turn) break;
          turn = undefined;
          nativeActive = false;
          if (p.turn.status !== 'completed') chat.reportTurn?.(promptId, true);
          if (signal.aborted || p.turn.status === 'interrupted') return 'cancelled';
          if (p.turn.status !== 'completed')
            throw new Error(
              print(p.turn.error?.message || 'Codex 未能完成本轮对话。').slice(0, 600),
            );
          let compactStats: TurnStats | undefined;
          const standalone = chat.compact && promptId === chat.messageId;
          if (sawCompact && (standalone || !contextAfterCompact)) {
            const result = await readCodexCompaction(
              rolloutPath,
              standalone
                ? {
                    threadId: thread,
                    turnId: p.turn.id,
                    collectTimings: timings.collector(),
                    durationMs:
                      p.turn.durationMs ??
                      (compactStartedAt === undefined
                        ? undefined
                        : Math.round(performance.now() - compactStartedAt)),
                  }
                : undefined,
            );
            compactStats = result?.stats;
            const reading = result?.reading;
            if (
              !contextAfterCompact &&
              reading &&
              (previousTotal === undefined || reading.total.totalTokens === previousTotal)
            )
              emit({ type: 'codex.usage', threadId: thread, model, contextOnly: true, ...reading });
          }
          chat.reportTurn?.(promptId, false, compactStats);
          sawCompact = false;
          compactStartedAt = undefined;
          completed = true;
          lastCompletedTurn = p.turn.id;
          hadBackground ||= hasTasks();
          for (const id of items.activity.shells) runningTools.delete(id);
          elapsed = 0;
          firstText = undefined;
          startedAt = null;
          if (hasInput() || (!chat.compact && (goalActive || goalRequests.size))) {
            betweenGoalTurns = true;
            break;
          }
          if (settleIdle()) return 'completed';
          break;
        }
      }
    }
    if (signal.aborted) return 'cancelled';
    if (completed && !nativeQuestions.size && !hasInput() && !hasTasks() && !failure)
      return 'completed';
    throw failure ?? new Error('Codex 在本轮完成前断开了连接。');
  } finally {
    tool?.close();
    for (const question of nativeQuestions.values()) question.abort();
    if (chat.goalControls) {
      delete chat.goalControls.goal;
      delete chat.goalControls.steer;
    }
    if (inbox) delete inbox.flush;
    for (const messageId of inbox?.awaiting.keys() ?? [])
      emit({ type: 'message.delivery', messageId, status: 'unconfirmed' });
    signal.removeEventListener('abort', stop);
    clearTimeout(stopTimer);
    clearTimeout(settleTimer);
    for (const sent of pending.values()) {
      clearTimeout(sent.timer);
      if (sent.method === 'turn/steer' && sent.messageId)
        emit({ type: 'message.delivery', messageId: sent.messageId, status: 'unconfirmed' });
    }
    lines.close();
    child.stdin.end();
    child.kill();
  }
}
