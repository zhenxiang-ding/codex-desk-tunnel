import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { EventPayload, ServerMessage, Session } from '@cc-desk-tunnel/protocol';

async function open(page: Page, terminal = false) {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const device = { id: randomUUID(), name: '本机' };
  const runId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '迁移会话',
    autoTitle: false,
    projectPath: 'D:\\fixture',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: {
      id: runId,
      connectionId,
      status: 'running',
      ...(terminal ? { surface: 'terminal', activity: 'idle' } : { surface: 'chat' }),
    },
  };
  let sequence = 0;
  const event = (payload: EventPayload) => ({
    sessionId: session.id,
    runId,
    payload,
    sequence: ++sequence,
    createdAt: now,
  });
  const events = [event({ type: 'codex.activity', shells: 1, agents: 2 })];
  let publish!: (payload: EventPayload) => void;
  let publishDevices!: (devices: Extract<ServerMessage, { type: 'devices' }>['devices']) => void;
  const requested: {
    type: string;
    text?: string;
    muted?: boolean;
    allowed?: boolean;
    answers?: Record<string, string>;
  }[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18895/ws', (route) => {
    const send = (message: object) => route.send(JSON.stringify(message));
    publishDevices = (devices) => send({ type: 'devices', devices });
    publish = (payload) => {
      const entry = event(payload);
      events.push(entry);
      send({ type: 'session.event', event: entry });
      if (payload.type === 'run.status') {
        session.activeRun =
          payload.status === 'completed'
            ? null
            : {
                ...session.activeRun,
                id: runId,
                status: payload.status,
                connectionId,
                waiting: payload.waiting,
              };
        send({ type: 'session.updated', session });
      } else if (payload.type === 'codex.activity' && session.activeRun) {
        session.activeRun.codexActivity = { shells: payload.shells, agents: payload.agents };
        send({ type: 'session.updated', session });
      }
    };
    route.onMessage((raw) => {
      const command = JSON.parse(String(raw));
      if (command.type === 'auth') {
        send({
          type: 'ready',
          connectionId,
          protocolVersion: PROTOCOL_VERSION,
          adapter: 'claude-code',
          accountProvider: 'codex',
          codexTerminalChat: true,
          codexSteer: true,
          sessionMute: true,
          projects: [],
          sessions: [session],
          version: '0.1.28',
        });
        send({
          type: 'devices',
          devices: [
            {
              ...device,
              ready: true,
              bg: [
                {
                  name: 'watch',
                  command: 'npm run dev',
                  shell: 'pwsh',
                  cwd: session.projectPath,
                  state: 'running',
                  pid: 10,
                  startedAt: now,
                  endedAt: null,
                  exitCode: null,
                  session: { id: session.id, title: session.title },
                },
              ],
            },
          ],
        });
        return;
      }
      if (!command.requestId) return;
      requested.push(command);
      if (command.type === 'session.subscribe')
        send({
          type: 'session.snapshot',
          requestId: command.requestId,
          session,
          events,
          firstSequence: 1,
          lastSequence: sequence,
          hasEarlier: false,
          mode: 'replace',
        });
      if (command.type === 'terminal.takeover') {
        session.activeRun = null;
        send({ type: 'session.updated', session });
      }
      if (command.type === 'session.mute') {
        session.muted = command.muted;
        send({ type: 'session.updated', session });
      }
      send({ type: 'response', requestId: command.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18895/ws');
  await page.getByLabel('服务凭据', { exact: true }).fill('fixture-for-migration-tests-only');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('.session-select').filter({ hasText: session.title }).click();
  return { requested, publish, publishDevices, connectionId };
}

for (const terminal of [false, true]) {
  test(`native question cards open inline and submit exact options in ${terminal ? 'terminal' : 'chat'} sessions`, async ({
    page,
  }) => {
    const { requested, publish } = await open(page, terminal);
    const approvalId = randomUUID();
    const labels = ['Preview locally', 'Preview, then publish', 'Publish as a draft', 'Postpone'];
    const questions = [
      {
        id: 'route',
        header: 'Route',
        question: 'What now?',
        options: labels.map((label, index) => ({ label, description: `Route ${index + 1}` })),
      },
      { id: 'note', header: 'Note', question: 'What now?', options: null, isSecret: true },
    ];
    publish({
      type: 'tool.requested',
      toolId: 'question-tool',
      name: 'AskUserQuestion',
      input: JSON.stringify({ provider: 'codex', questions }),
      target: 'Linux',
    });
    publish({ type: 'approval.requested', toolId: 'question-tool', approvalId });
    const card = page
      .locator('.transcript .work[open]')
      .getByRole('form', { name: 'Codex 的提问' });
    await expect(card).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(card.getByRole('radio')).toHaveCount(4);
    for (const [index, label] of labels.entries()) {
      await expect(card.getByRole('radio').nth(index)).toHaveAccessibleName(label);
      await expect(card.getByRole('radio').nth(index)).toContainText(`Route ${index + 1}`);
    }
    const submit = card.getByRole('button', { name: '提交回答' });
    await expect(submit).toBeDisabled();
    await card.getByRole('radio', { name: labels[1], exact: true }).click();
    const note = card.getByLabel('其他回答：What now?');
    await expect(note).toHaveAttribute('type', 'password');
    await note.fill('Use staging');
    await submit.click();
    await expect
      .poll(() => requested.find(({ type }) => type === 'approval.reply'))
      .toMatchObject({
        allowed: true,
        answers: { route: labels[1], note: 'Use staging' },
      });
    publish({ type: 'approval.resolved', approvalId, allowed: true });
    await expect(card).toHaveCount(0);
  });
}

test('a completed Codex reply with four text options opens an inline card and sends the selected option', async ({
  page,
}) => {
  const { requested, publish, connectionId } = await open(page);
  publish({
    type: 'message.user',
    messageId: randomUUID(),
    text: '请让我在四种方案中选择一项',
    scenario: 'chat',
  });
  publish({ type: 'text.delta', messageId: randomUUID(), text: '我会打开四选一提问。' });
  publish({
    type: 'text.delta',
    messageId: randomUUID(),
    text: '请选择一项操作。\n\n- 预览\n- 保存草稿\n- 生成报告\n- 稍后处理',
  });
  publish({ type: 'text.delta', messageId: randomUUID(), text: '请在上方选择一项。' });
  const card = page.locator('.transcript .work[open]').getByRole('form', { name: 'Codex 的提问' });
  await expect(card).toHaveCount(0);
  publish({ type: 'run.status', status: 'completed', connectionId });
  await expect(card).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(card.getByRole('radio')).toHaveText(['预览', '保存草稿', '生成报告', '稍后处理']);
  await card.getByRole('button', { name: '不回答' }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: '回答 Codex 的提问' }).click();
  await card.getByRole('radio', { name: '保存草稿' }).click();
  await card.getByRole('button', { name: '提交回答' }).click();
  await expect
    .poll(() => requested.find(({ type }) => type === 'message.send'))
    .toMatchObject({ text: '我选择：保存草稿' });
  await expect(card).toHaveCount(0);
});

test('an ordinary Markdown list stays in the conversation', async ({ page }) => {
  const { publish, connectionId } = await open(page);
  publish({
    type: 'message.user',
    messageId: randomUUID(),
    text: '总结做完的工作',
    scenario: 'chat',
  });
  publish({
    type: 'text.delta',
    messageId: randomUUID(),
    text: '已经完成这些工作：\n\n1. 预览\n2. 保存草稿\n3. 生成报告',
  });
  publish({ type: 'run.status', status: 'completed', connectionId });
  await expect(page.getByText('生成报告', { exact: true })).toBeVisible();
  await expect(page.getByRole('form', { name: 'Codex 的提问' })).toHaveCount(0);
});

test('the file button badge follows native shells, agents and managed services', async ({
  page,
}) => {
  const { publishDevices, publish, connectionId } = await open(page);
  await page.evaluate(() => {
    // Vite's browser sign-in uses the same App. Expose the desktop file capability once connected.
    Object.defineProperty(window, 'desktop', {
      configurable: true,
      value: {
        files: {},
        boot: {},
        setBusy: async () => {},
        gitBranch: async () => null,
        onNotifyClicked: () => () => {},
        saveDrafts: async () => {},
        disconnectProxy: async () => {},
      },
    });
  });
  const now = new Date().toISOString();
  const service = {
    name: 'watch',
    command: 'npm run dev',
    shell: 'pwsh' as const,
    cwd: 'D:\\fixture',
    state: 'running' as const,
    pid: 10,
    startedAt: now,
    endedAt: null,
    exitCode: null,
  };
  const device = { id: randomUUID(), name: 'Build machine', ready: true, bg: [service] };
  const peer = { ...device, id: randomUUID(), name: 'Development machine' };
  const button = page.getByRole('button', { name: /打开文件面板/ });
  const badge = button.locator('.panel-count-badge');
  publishDevices([device, peer]);
  await expect(badge).toHaveText('5');
  await expect(button).toHaveAccessibleDescription('5 个后台进程');
  publishDevices([
    device,
    { ...peer, bg: [{ ...service, state: 'exited', pid: null, endedAt: now, exitCode: 0 }] },
  ]);
  await expect(badge).toHaveText('4');
  publishDevices([
    { ...device, bg: [] },
    { ...peer, bg: [] },
  ]);
  publish({ type: 'run.status', connectionId, status: 'running', waiting: 'background' });
  await expect(badge).toHaveText('3');
  await expect(page.getByText('Codex 已答完，继续接收后台任务状态')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '结束后台任务' })).toBeVisible();
  publish({ type: 'codex.activity', shells: 1, agents: 0 });
  await expect(badge).toHaveText('1');
  publish({ type: 'codex.activity', shells: 0, agents: 0 });
  await expect(badge).toHaveCount(0);
});

test('a native plan expands automatically and retains its folded state across progress updates', async ({
  page,
}) => {
  const { publish, connectionId } = await open(page);
  const activities = page.getByRole('status', { name: '运行中的任务' });
  await expect(activities.locator('[data-kind]')).toHaveText(['1 Shell', '2 Agents', '1 后台服务']);
  const checklist = page.getByRole('region', { name: '任务清单' });
  const toggle = checklist.getByRole('button');
  const input = page.getByRole('textbox', { name: '消息' });
  const steps = [
    { step: '读取配置', status: 'inProgress' },
    { step: '检查变更', status: 'pending' },
  ] as const;
  await input.focus();
  await expect(checklist).toHaveCount(0);
  publish({ type: 'codex.plan', steps: [...steps] });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toContainText('0/2 已完成');
  await expect(checklist.getByRole('listitem')).toHaveText(['读取配置', '检查变更']);
  await expect(checklist.getByRole('img', { name: '进行中' })).toBeVisible();
  await expect(input).toBeFocused();

  await toggle.click();
  publish({
    type: 'codex.plan',
    steps: [
      { ...steps[0], status: 'completed' },
      { ...steps[1], status: 'inProgress' },
    ],
  });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('1/2 已完成');
  await expect(toggle).toContainText('检查变更');
  await expect(checklist.getByRole('list')).toBeHidden();
  await toggle.click();
  await expect(checklist.getByRole('img', { name: '已完成' })).toBeVisible();

  publish({ type: 'codex.plan', steps: steps.map(({ step }) => ({ step, status: 'completed' })) });
  await expect(toggle).toContainText('2/2 已完成');
  publish({ type: 'codex.plan', steps: [] });
  await expect(checklist).toHaveCount(0);
  publish({ type: 'codex.plan', steps: [...steps] });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  publish({ type: 'run.status', status: 'completed', connectionId });
  await expect(checklist).toHaveCount(0);
});

test('an idle terminal accepts graphical messages and can be taken over', async ({ page }) => {
  const { requested } = await open(page, true);
  await page.getByRole('textbox', { name: '消息' }).fill('送到同一个终端');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect
    .poll(() => requested.find(({ type }) => type === 'message.send')?.text)
    .toBe('送到同一个终端');
  await page.getByRole('button', { name: '接着聊', exact: true }).click();
  await expect.poll(() => requested.some(({ type }) => type === 'terminal.takeover')).toBe(true);
  await expect(page.getByRole('button', { name: '接着聊', exact: true })).toHaveCount(0);
});

test('session mute reaches the service and Markdown export exposes scope and content', async ({
  page,
}) => {
  const { requested } = await open(page);
  const row = page.locator('.session-row').filter({ hasText: '迁移会话' });
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '会话免打扰', exact: true }).click();
  await expect.poll(() => requested.find(({ type }) => type === 'session.mute')?.muted).toBe(true);
  await expect(row.getByLabel('会话免打扰')).toBeVisible();
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '导出 Markdown', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '导出 Markdown' });
  await dialog.getByLabel('导出内容').selectOption('answers');
  await dialog.getByLabel('导出范围').selectOption('recent');
  await expect(dialog.getByLabel('轮数')).toHaveValue('20');
});
