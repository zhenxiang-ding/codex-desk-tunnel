import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowUp,
  Folder,
  Play,
  Plus,
  RefreshCw,
  SendHorizontal,
  Shrink,
  Square,
  SquareSlash,
} from 'lucide-react';
import { describeCodexGoal, isWindowsPath, skillMention } from '@cc-desk-tunnel/protocol';
import type {
  AccountQuota,
  CodexModel,
  Effort,
  NativeCapabilities,
  NativeMetrics,
  NativeSession,
  PermissionMode,
  Session,
} from '@cc-desk-tunnel/protocol';
import { codexCommandPrefix, codexCommands, parseCodexCommand } from './codex-commands.ts';
import { isNewer } from './paths.ts';
import CodexSkillPicker from './CodexSkillPicker.tsx';
import CodexCommandPanel from './CodexCommandPanel.tsx';
import { copyText } from './copy.tsx';
import { transcript } from './transcript.ts';
import { CodexSettings } from './CodexSettings.tsx';
import { Modal } from './ui.tsx';
import { slashCommands } from './commands.ts';
import { CodexToolbar, approvalLabels } from './CodexToolbar.tsx';
import type { ProxyClient } from './client.ts';
import ProjectBranch from './ProjectBranch.tsx';
import TaskChecklist from './TaskChecklist.tsx';
import BackgroundActivity, { activityCounts } from './BackgroundActivity.tsx';
import ComposerControls from './ComposerControls.tsx';
import MessageInput, { messageLimit } from './MessageInput.tsx';
import type { MessageInputHandle } from './MessageInput.tsx';
import PermissionMenu from './PermissionMenu.tsx';
import { IconButton } from './ui.tsx';
import type { MenuPosition } from './ui.tsx';

export type Scenario = 'chat' | 'tool' | 'question' | 'plan' | 'error';
// A draft that is only a slash and an optional command name opens the command menu.
const slashDraft = /^[/\\][^ \n]*$/;

export default function Composer({
  session,
  projectName,
  chooseProject,
  localProject,
  codexAction,
  draft,
  setDraft,
  native,
  codex = false,
  client,
  connected,
  busy,
  refreshing,
  canRefreshModels,
  ownsRun,
  inputDisabled,
  terminalChat,
  controlsDisabled,
  slashOpen,
  setSlashOpen,
  canCompact,
  scenario,
  setScenario,
  capabilities,
  nativeSession,
  metrics,
  quota,
  openAccount,
  send,
  steer,
  resume,
  compact,
  refresh,
  configure,
  stop,
}: {
  session: Session;
  // Absent for a session that belongs to no project.
  projectName: string | null;
  // Opens the list of projects the session can be moved to; absent while it cannot be moved.
  localProject: boolean;
  codexAction: (
    name:
      | 'config'
      | 'usage'
      | 'rename'
      | 'export'
      | 'new'
      | 'worktree'
      | 'fork'
      | 'resume'
      | 'delete'
      | 'cd'
      | 'theme'
      | 'quit',
    args?: string,
  ) => void;
  chooseProject?: (position: MenuPosition) => void;
  draft: string;
  setDraft: (text: string) => void;
  native: boolean;
  codex?: boolean;
  client: ProxyClient;
  connected: boolean;
  busy: boolean;
  refreshing: boolean;
  canRefreshModels: boolean;
  ownsRun: boolean;
  inputDisabled: boolean;
  terminalChat?: boolean;
  controlsDisabled: boolean;
  slashOpen: boolean;
  setSlashOpen: (open: boolean) => void;
  canCompact: boolean;
  scenario: Scenario;
  setScenario: (scenario: Scenario) => void;
  capabilities: NativeCapabilities | null;
  nativeSession: NativeSession | null;
  metrics: NativeMetrics | null;
  quota: AccountQuota | null;
  openAccount: () => void;
  // Sends the draft, or the text given instead of it.
  send: (text?: string) => void;
  steer?: (runId: string) => void;
  // Present when the session's last turn was stopped or cut off: takes it up again without a message.
  resume?: () => void;
  compact: () => void;
  refresh: () => void;
  configure: (values: {
    codex?: Session['codex'];
    model?: string | null;
    effort?: Effort | null;
    permissionMode?: PermissionMode;
  }) => Promise<void>;
  stop: () => void;
}) {
  const input = useRef<MessageInputHandle>(null);
  const tooLong = draft.length > messageLimit;
  const toolbar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = toolbar.current!;
    const fit = () => {
      bar.classList.remove('compact-permission');
      bar.classList.add('measuring');
      bar.classList.toggle(
        'compact-permission',
        bar.lastElementChild!.getBoundingClientRect().right +
          parseFloat(getComputedStyle(bar).paddingRight) >
          bar.getBoundingClientRect().right,
      );
      bar.classList.remove('measuring');
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    for (const child of bar.children) observer.observe(child);
    return () => observer.disconnect();
  }, [session, native, capabilities, nativeSession, !!resume, !!draft.trim()]);
  const [dropping, setDropping] = useState(false);
  // The command menu: this window's own actions, then Claude Code's commands that fit what follows the slash. Enter
  // runs the one picked; Tab or a click puts a command in the box, to be given its arguments.
  // Until the keys pick one, the first that can be used is picked.
  const [pick, setPick] = useState<number | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const typed = slashOpen ? draft.slice(1).toLowerCase() : '';
  const items: {
    key: string;
    icon: ReactNode;
    title: ReactNode;
    detail: ReactNode;
    disabled: boolean;
    run: () => void;
    fill?: string;
  }[] = [
    ...('compact'.startsWith(typed)
      ? [
          {
            key: 'compact',
            icon: <Shrink />,
            title: '压缩上下文',
            detail: metrics?.context ? `已使用 ${metrics.context.percentage}%` : '/compact',
            disabled: controlsDisabled || !canCompact,
            run: compact,
          },
        ]
      : []),
    ...('refresh'.startsWith(typed)
      ? [
          {
            key: 'refresh',
            icon: <RefreshCw />,
            title: '刷新原生状态',
            detail: '上下文与订阅额度',
            disabled: controlsDisabled || refreshing,
            run: () => {
              setSlashOpen(false);
              setDraft('');
              refresh();
            },
          },
        ]
      : []),
    ...(slashOpen ? slashCommands(capabilities, typed) : []).map((command) => ({
      key: `/${command.name}`,
      icon: <SquareSlash />,
      title: (
        <>
          /{command.name}
          {command.argumentHint && <em>{command.argumentHint}</em>}
        </>
      ),
      detail: command.description,
      disabled: inputDisabled,
      run: () => send(`/${command.name}`),
      fill: `/${command.name} `,
    })),
  ];
  const [serviceTiers, setServiceTiers] = useState<NonNullable<CodexModel['serviceTiers']>>([]);
  const [commandMenu, setCommandMenu] = useState<{
    name: 'approval' | 'model';
    sequence: number;
  } | null>(null);
  const [panel, setPanel] = useState<'skills' | 'memories' | 'goal' | null>(null);
  const [interaction, setInteraction] = useState<{ id: string; name: string } | null>(null);
  const [commandResult, setCommandResult] = useState('');
  const [commandBusy, setCommandBusy] = useState(false);
  const openingCommand = useRef(false);
  const [objective, setObjective] = useState('');
  const supportsGoals = codex && !!client.state.service && !isNewer('0.1.15', client.state.service);
  const goalDuringRun =
    supportsGoals && connected && !busy && ownsRun && session.activeRun?.surface !== 'terminal';
  const notice = client.state.events[session.id]?.findLast(
    ({ payload }) => payload.type === 'native.notice' && payload.codexGoal !== undefined,
  )?.payload;
  const plan = session.activeRun
    ? client.state.events[session.id]?.findLast(
        (event) => event.runId === session.activeRun?.id && event.payload.type === 'codex.plan',
      )?.payload
    : undefined;
  const activity = activityCounts(client.state.events[session.id] ?? [], session.activeRun?.id);
  const services = client.state.devices.reduce(
    (count, device) =>
      count +
      (device.bg?.filter(
        (service) => service.state === 'running' && service.session?.id === session.id,
      ).length ?? 0),
    0,
  );
  const goal =
    session.codexGoal !== undefined
      ? session.codexGoal
      : notice?.type === 'native.notice'
        ? notice.codexGoal
        : undefined;
  async function goalAction(text: string) {
    if (!supportsGoals) {
      setSlashError('请先将服务端升级到 0.1.15，以便在对话中管理 Codex 目标。');
      return false;
    }
    setPanel('goal');
    setSlashError('');
    try {
      await client.request({ type: 'message.send', sessionId: session.id, text, scenario: 'chat' });
      return shown.current === session.id;
    } catch (e) {
      if (shown.current === session.id)
        setSlashError(e instanceof Error ? e.message : '目标操作失败。');
      return false;
    }
  }
  const [slashError, setSlashError] = useState('');
  useEffect(() => {
    setPanel(null);
    setSlashError('');
    setCommandMenu(null);
    setObjective('');
    setInteraction(null);
    setCommandResult('');
  }, [session.id]);
  const commandRun =
    session.activeRun?.codexCommand && session.activeRun.activity === 'idle' && connected && !busy
      ? session.activeRun
      : undefined;
  function dispatchCommand(text: string, released = false) {
    const command = parseCodexCommand(text);
    if (!command && text !== '/') return false;
    const name = command?.name,
      args = command?.args;
    setSlashOpen(false);
    setSlashError('');
    setCommandResult('');
    if (!name) {
      setSlashOpen(true);
      return true;
    }
    if (commandRun && !released) {
      void client
        .request({
          type: 'codex.command.finish',
          sessionId: session.id,
          interactionId: commandRun.id,
          onlyAtPrompt: true,
        })
        .then(
          () => {
            if (shown.current === session.id) {
              setInteraction(null);
              dispatchCommand(text, true);
            }
          },
          (e) => {
            if (shown.current === session.id) setSlashError(e.message);
          },
        );
      return true;
    }
    if (name === 'goal') {
      void goalAction(text).then((accepted) => {
        if (accepted) setDraft('');
      });
      return true;
    } else if (args && name === 'permissions') {
      const requested = args.toLowerCase().replace(/[ _]+/g, '-');
      const preset = (Object.keys(approvalLabels) as (keyof typeof approvalLabels)[]).find(
        (p) => p === requested,
      );
      if (!preset) {
        setSlashError('可选审批模式：' + Object.values(approvalLabels).join('、'));
        return true;
      }
      if (
        preset === 'full-access' &&
        !window.confirm('允许此会话完全访问文件和网络，并停止请求审批？')
      )
        return true;
      void configure({ codex: { approval: preset } });
    } else if (args && name === 'model') {
      const [model, effort, ...extra] = args.trim().split(/\s+/);
      void client
        .fetch({ type: 'codex.models.get' })
        .then(async (result) => {
          if (shown.current !== session.id) return;
          const selected = result.models.find((m) => m.model === model);
          if (
            !selected ||
            extra.length ||
            (effort &&
              !selected.supportedReasoningEfforts?.some((e) => e.reasoningEffort === effort))
          )
            throw Error('模型或推理强度不可用。输入 /model 查看本账号的选项。');
          await configure({ codex: { model, effort: effort ?? null, serviceTier: null } });
        })
        .catch((e) => {
          if (shown.current === session.id) setSlashError(e.message);
        });
    } else if (!args && (name === 'permissions' || name === 'model')) {
      setCommandMenu((v) => ({
        name: name === 'permissions' ? 'approval' : 'model',
        sequence: (v?.sequence ?? 0) + 1,
      }));
    } else if (name === 'compact' && !args) {
      if (canCompact) compact();
      else setSlashError('当前会话还没有可压缩的上下文。');
    } else if (!args && name === 'skills' && window.desktop) {
      setPanel('skills');
    } else if (!args && name === 'memories' && window.desktop) {
      setPanel('memories');
    } else if (name === 'worktree' && localProject && window.desktop && !args) {
      codexAction('worktree');
    } else if (name === 'logout' && !args && window.desktop) {
      if (!window.confirm('退出 VPS 上的 Codex 账号？')) return true;
      void client.request({ type: 'account.logout' }).catch((e) => setSlashError(e.message));
    } else if (name === 'diff' && !args && localProject && window.desktop) {
      void window.desktop.gitDiff(session.projectPath).then(
        (result) => {
          if (shown.current === session.id)
            setCommandResult(result || '工作区和暂存区都没有改动。');
        },
        (e) => {
          if (shown.current === session.id) setSlashError(e.message);
        },
      );
    } else if (name === 'pwd' && !args) {
      setCommandResult(session.projectPath);
    } else if (name === 'copy' && !args) {
      const reply = transcript(client.state.events[session.id] ?? []).findLast(
        (item) => item.kind === 'assistant',
      );
      if (reply?.kind === 'assistant')
        void copyText(reply.text).then(
          () => setCommandResult('已复制最近一条回复。'),
          (e) => setSlashError(e.message),
        );
      else setSlashError('当前会话还没有可复制的回复。');
    } else if (name === 'mention' && window.desktop && !args) {
      void window.desktop.chooseFiles().then((paths) => {
        if (shown.current === session.id) attach(paths);
      });
    } else if (name === 'clear' && !args) codexAction('new');
    else if ((name === 'quit' || name === 'exit') && !args) codexAction('quit');
    else if (
      (name === 'usage' ||
        name === 'config' ||
        name === 'theme' ||
        name === 'fork' ||
        name === 'export' ||
        name === 'delete' ||
        name === 'new') &&
      !args
    )
      codexAction(name);
    else if (name === 'rename' || name === 'cd' || name === 'resume') codexAction(name, args);
    else if (serviceTiers.some((t) => t.name.toLowerCase() === name) && !args) {
      const tier = serviceTiers.find((t) => t.name.toLowerCase() === name)!;
      void configure({
        codex: { serviceTier: session.codex?.serviceTier === tier.id ? 'default' : tier.id },
      });
    } else {
      if (!codexCommands('', serviceTiers).some((row) => row.name === name)) {
        setSlashError('无法识别命令 /' + name + '。输入 / 可查看命令列表。');
        return true;
      }
      if (!client.state.service || isNewer('0.1.16', client.state.service)) {
        setSlashError('请升级服务端到 0.1.16 或更高版本，以便在对话中执行这条命令。');
        return true;
      }
      if (openingCommand.current) return true;
      openingCommand.current = true;
      setCommandBusy(true);
      void client
        .fetch({
          type: 'codex.command.start',
          sessionId: session.id,
          command: '/' + name + (args ? ' ' + args : ''),
        })
        .then(
          (r) => {
            if (shown.current !== session.id) return;
            setInteraction({ id: r.interactionId, name: '/' + name });
            setDraft('');
          },
          (e) => {
            if (shown.current === session.id) setSlashError(e.message);
          },
        )
        .finally(() => {
          openingCommand.current = false;
          setCommandBusy(false);
        });
      return true;
    }
    setDraft('');
    return true;
  }
  const runningChat = codex && !!session.activeRun && session.activeRun.surface !== 'terminal';
  const followUp = runningChat && !inputDisabled;
  const steerRunId =
    runningChat && steer && !commandRun && !session.activeRun?.codexCommand
      ? session.activeRun?.id
      : undefined;
  const steerKeys = /Mac/i.test(navigator.platform) ? '⌘+Enter' : 'Ctrl+Enter';
  const sendLabel = runningChat && !session.activeRun?.codexCommand ? '排队发送' : '发送消息';
  const steerDisabled = inputDisabled || !draft.trim() || tooLong || !!parseCodexCommand(draft);
  function steerDraft() {
    if (steerRunId && !steerDisabled) steer?.(steerRunId);
  }
  function submit() {
    if (commandRun && !tooLong) {
      if (dispatchCommand(draft)) return;
      void client
        .request({
          type: 'codex.command.reply',
          sessionId: session.id,
          interactionId: commandRun.id,
          text: draft,
        })
        .then(
          () => {
            if (shown.current === session.id) setDraft('');
          },
          (e) => {
            if (shown.current === session.id) setSlashError(e.message);
          },
        );
      return;
    }
    if (tooLong || (inputDisabled && !(goalDuringRun && parseCodexCommand(draft)?.name === 'goal')))
      return;
    if (terminalChat && parseCodexCommand(draft)) {
      setSlashError('请在终端中执行斜杠命令，或接管会话后再执行。');
      return;
    }
    const command = followUp && parseCodexCommand(draft);
    if (command && command.name !== 'goal') {
      setSlashError('请在当前运行结束后执行此命令。');
      return;
    }
    if (codex && dispatchCommand(draft)) return;
    send();
  }
  const shownItems: typeof items = codex
    ? codexCommands(typed, serviceTiers).map(({ name, description }) => ({
        key: name,
        title: '/' + name,
        icon: <SquareSlash />,
        detail: description,
        disabled:
          commandBusy ||
          ((inputDisabled || followUp) && !commandRun && !(goalDuringRun && name === 'goal')),
        run: () => dispatchCommand('/' + name),
      }))
    : items;
  const menuShown = native && slashOpen && shownItems.length > 0;
  const at =
    pick === null
      ? Math.max(
          0,
          shownItems.findIndex((item) => !item.disabled),
        )
      : Math.min(pick, shownItems.length - 1);
  useEffect(() => {
    menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, menuShown]);
  function fill(text: string) {
    setDraft(text);
    setSlashOpen(false);
    input.current?.focus();
  }
  // A file reaches Claude as its Windows path in the message, where it was put: Claude reads it through the
  // execution channel, the same way it reads the project. The box shows it as the file (see MessageInput).
  function attach(paths: string[]) {
    if (paths.length) input.current?.insert(paths);
  }
  const shown = useRef(session.id);
  shown.current = session.id;
  // Files copied in Explorer have a path. A picture that is only on the clipboard (a screenshot, an image
  // copied from a page) has none: the client saves it on this computer and its path is attached like any other.
  async function paste(files: File[]) {
    const pasted = session.id;
    const found: string[] = [];
    for (const file of files) {
      const path = window.desktop!.pathForFile(file);
      if (path) found.push(path);
      else if (file.type.startsWith('image/'))
        try {
          found.push(
            await window.desktop!.saveImage(file.type, new Uint8Array(await file.arrayBuffer())),
          );
        } catch {
          // A picture that could not be saved is left out; the rest is still attached.
        }
    }
    if (shown.current === pasted) attach(found);
  }
  return (
    <div className="composer-area">
      {commandResult && (
        <pre className="codex-command-result" role="status">
          {commandResult}
        </pre>
      )}
      {interaction && (
        <CodexCommandPanel
          key={interaction.id}
          client={client}
          sessionId={session.id}
          interactionId={interaction.id}
          name={interaction.name}
          hide={() => setInteraction(null)}
        />
      )}
      {!interaction && session.activeRun?.codexCommand && (
        <button
          className="button"
          type="button"
          onClick={() =>
            setInteraction({ id: session.activeRun!.id, name: session.activeRun!.codexCommand! })
          }
        >
          继续操作 {session.activeRun.codexCommand}
        </button>
      )}
      {slashError && panel !== 'goal' && <p role="alert">{slashError}</p>}
      {panel === 'goal' && (
        <Modal title="会话目标" onClose={() => setPanel(null)}>
          <p role="status">{goal !== undefined ? describeCodexGoal(goal) : '正在读取当前目标…'}</p>
          {slashError && <p role="alert">{slashError}</p>}
          <form
            className="dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (objective.trim()) {
                void goalAction('/goal ' + objective.trim()).then((accepted) => {
                  if (accepted) setObjective('');
                });
              }
            }}
          >
            <label>
              目标内容
              <input
                value={objective}
                maxLength={15990}
                onChange={(event) => setObjective(event.target.value)}
              />
            </label>
            <button className="button" disabled={!connected || !objective.trim()}>
              {goal ? '更新目标' : '开始执行'}
            </button>
          </form>
          {goal && (
            <div className="dialog-actions">
              {goal.status === 'active' ? (
                <button
                  type="button"
                  className="button"
                  disabled={!connected}
                  onClick={() => void goalAction('/goal pause')}
                >
                  暂停目标
                </button>
              ) : (
                <button
                  type="button"
                  className="button"
                  disabled={!connected}
                  onClick={() => void goalAction('/goal resume')}
                >
                  继续目标（resume）
                </button>
              )}
              <button
                type="button"
                className="button"
                disabled={!connected}
                onClick={() => void goalAction('/goal clear')}
              >
                清除目标（clear）
              </button>
            </div>
          )}
        </Modal>
      )}
      {panel === 'skills' && (
        <CodexSkillPicker
          client={client}
          sessionId={session.id}
          close={() => setPanel(null)}
          choose={(skill) => {
            setPanel(null);
            fill(skillMention(skill) + ' ');
          }}
        />
      )}
      {panel === 'memories' && (
        <Modal title="Codex 记忆" onClose={() => setPanel(null)}>
          <CodexSettings client={client} section="memories" />
        </Modal>
      )}
      {menuShown && (
        <div className="slash-menu" role="listbox" aria-label="会话命令" ref={menu}>
          {shownItems.map((item, index) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={index === at}
              disabled={item.disabled}
              // The message box keeps the focus, and with it the keys.
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setPick(index)}
              onClick={() => (item.fill ? fill(item.fill) : item.run())}
            >
              {item.icon}
              <span>
                {item.title}
                <small>{item.detail}</small>
              </span>
            </button>
          ))}
        </div>
      )}
      {plan?.type === 'codex.plan' && plan.steps.length > 0 && <TaskChecklist steps={plan.steps} />}
      <BackgroundActivity counts={activity} services={services} />
      <div className="composer-context">
        <button
          type="button"
          className="chip quiet"
          aria-label="会话所在的项目"
          aria-haspopup="menu"
          title={session.projectPath}
          disabled={!chooseProject}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            chooseProject!({ x: box.left, y: box.top - 6, above: true });
          }}
        >
          <Folder />
          <span>{projectName ?? '普通会话'}</span>
        </button>
        {localProject && window.desktop && (
          <ProjectBranch
            key={session.projectPath}
            path={session.projectPath}
            running={!!session.activeRun}
            disabled={controlsDisabled}
          />
        )}
      </div>
      <form
        className={`composer ${dropping ? 'dropping' : ''}`}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onDragOver={(event) => {
          if (!window.desktop || inputDisabled || !event.dataTransfer.types.includes('Files'))
            return;
          event.preventDefault();
          setDropping(true);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={(event) => {
          setDropping(false);
          if (!window.desktop || inputDisabled || !event.dataTransfer.files.length) return;
          event.preventDefault();
          void paste([...event.dataTransfer.files]);
        }}
      >
        <MessageInput
          ref={input}
          windows={isWindowsPath(session.projectPath)}
          placeholder={
            session.activeRun?.codexCommand
              ? '继续对话，或展开命令操作'
              : session.activeRun?.surface === 'terminal'
                ? terminalChat
                  ? session.activeRun.activity === 'waiting'
                    ? '请先在终端完成当前确认'
                    : '发送消息到 Codex 终端…'
                  : '会话在终端中打开，结束终端后可以在这里接着聊'
                : runningChat && !steer
                  ? '当前服务只支持排队发送。升级服务端后可即时补充。'
                  : '随心输入…'
          }
          value={draft}
          disabled={inputDisabled && !goalDuringRun && !commandRun}
          onChange={(text) => {
            setDraft(text);
            setSlashOpen(native && (codex ? codexCommandPrefix : slashDraft).test(text));
            setPick(null);
          }}
          onPaste={(event) => {
            // Pasted text is left to the browser, also when a program put a picture of it beside the text.
            if (!window.desktop || !event.clipboardData.files.length) return;
            const files = [...event.clipboardData.files];
            const text = event.clipboardData.getData('text/plain');
            const usable = files.filter(
              (file) =>
                window.desktop!.pathForFile(file) || (!text && file.type.startsWith('image/')),
            );
            if (!usable.length) return;
            event.preventDefault();
            void paste(usable);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setSlashOpen(false);
              return;
            }
            if (menuShown && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setPick(
                (at + (event.key === 'ArrowDown' ? 1 : shownItems.length - 1)) % shownItems.length,
              );
              return;
            }
            if (menuShown && event.key === 'Tab' && !event.shiftKey) {
              event.preventDefault();
              const command =
                shownItems[at].fill ?? (codex ? '/' + shownItems[at].key + ' ' : undefined);
              if (command) fill(command);
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              const steering =
                followUp && !session.activeRun?.codexCommand && (event.ctrlKey || event.metaKey);
              // A touch keyboard has no Shift+Enter: there Enter starts a new line and the send button sends.
              if (!steering && !menuShown && matchMedia('(pointer: coarse)').matches) return;
              event.preventDefault();
              if (!menuShown) {
                if (steering) steerDraft();
                else submit();
              } else if (!shownItems[at].disabled) shownItems[at].run();
            }
          }}
        />
        <div className="composer-toolbar" ref={toolbar}>
          {window.desktop && (
            <IconButton
              title="添加文件：把文件的路径放进消息"
              className="attach-button"
              disabled={inputDisabled}
              onClick={() => void window.desktop!.chooseFiles().then(attach)}
            >
              <Plus />
            </IconButton>
          )}
          {codex ? (
            <CodexToolbar
              client={client}
              session={session}
              disabled={controlsDisabled}
              commandMenu={commandMenu}
              setServiceTiers={setServiceTiers}
              metrics={metrics}
              quota={quota}
              openAccount={openAccount}
              configure={(c) => configure({ codex: c })}
            />
          ) : !native ? (
            <label className="scenario-label">
              场景
              <select
                aria-label="模拟场景"
                value={scenario}
                onChange={(event) => setScenario(event.target.value as Scenario)}
                disabled={!!session.activeRun || busy}
              >
                <option value="chat">对话</option>
                <option value="tool">工具审批</option>
                <option value="question">提问</option>
                <option value="plan">计划</option>
                <option value="error">上游错误</option>
              </select>
            </label>
          ) : (
            <PermissionMenu
              mode={session.permissionMode}
              disabled={controlsDisabled}
              change={(permissionMode) => void configure({ permissionMode })}
            />
          )}
          {!codex && <span className="toolbar-space" />}
          {native && !codex && (
            <ComposerControls
              key={session.id}
              model={session.model}
              effort={session.effort}
              capabilities={capabilities}
              nativeSession={nativeSession}
              metrics={metrics}
              quota={quota}
              openAccount={openAccount}
              disabled={controlsDisabled}
              configure={configure}
              refresh={refresh}
              refreshing={refreshing}
              canRefreshModels={canRefreshModels}
            />
          )}
          {session.activeRun &&
            session.activeRun.waiting !== 'background' &&
            session.activeRun.surface !== 'terminal' && (
              <IconButton
                title="停止运行"
                className="stop-button"
                disabled={!connected || !ownsRun || busy}
                onClick={stop}
              >
                <Square />
              </IconButton>
            )}
          {steerRunId && (
            <IconButton
              title={`即时补充（${steerKeys}）`}
              disabled={steerDisabled}
              onClick={steerDraft}
            >
              <SendHorizontal />
            </IconButton>
          )}
          {resume && !draft.trim() ? (
            <IconButton title="接着上一轮继续" className="send-button" onClick={resume}>
              <Play />
            </IconButton>
          ) : (
            (!session.activeRun || native) && (
              <button
                type="submit"
                className="icon-button send-button"
                aria-label={sendLabel}
                title={tooLong ? `消息超过 ${messageLimit} 字，删减后再发送` : sendLabel}
                disabled={
                  !draft.trim() ||
                  tooLong ||
                  (inputDisabled &&
                    !commandRun &&
                    !(goalDuringRun && parseCodexCommand(draft)?.name === 'goal'))
                }
              >
                <ArrowUp />
              </button>
            )
          )}
        </div>
      </form>
    </div>
  );
}
