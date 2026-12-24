import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { EventPayload, Session } from '@cc-desk-tunnel/protocol';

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
  const requested: { type: string; text?: string; muted?: boolean }[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18895/ws', (route) => {
    const send = (message: object) => route.send(JSON.stringify(message));
    publish = (payload) => {
      const entry = event(payload);
      events.push(entry);
      send({ type: 'session.event', event: entry });
      if (payload.type === 'run.status' && payload.status === 'completed') {
        session.activeRun = null;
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
  return { requested, publish, connectionId };
}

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
