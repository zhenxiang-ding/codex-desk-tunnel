import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

// The commands Claude Code reported for the session, a skill of the user's among them.
const commands = [
  { name: 'compact', description: 'Clear history but keep a summary', argumentHint: '' },
  { name: 'review', description: 'Review a pull request', argumentHint: '<pr>' },
  { name: 'security-review', description: 'Security review', argumentHint: '' },
  { name: 'context', description: 'Show context usage', argumentHint: '' },
  { name: 'usage', description: 'Show usage', argumentHint: '', aliases: ['cost', 'stats'] },
  { name: 'clear', description: 'Clear conversation history', argumentHint: '' },
  { name: 'model', description: 'Set the model', argumentHint: '[model]' },
  { name: 'my-skill', description: 'Run my own skill', argumentHint: '' },
  // Controls of their own here, and the CLI's internal ones, as Claude Code 2.1.293 lists them.
  { name: 'effort', description: 'Set effort level', argumentHint: '<low|medium|high>' },
  { name: 'rename', description: 'Rename the current conversation', argumentHint: '[name]' },
  { name: '__remote-workflow', description: 'Run the workflow script', argumentHint: '' },
  { name: 'workflow-launch-exec', description: 'Execute a workflow handoff', argumentHint: '' },
];

async function open(
  page: Page,
  codex = false,
  running: boolean | 'background' = false,
  supportsSteer = true,
) {
  const now = new Date().toISOString();
  const connectionId = randomUUID();
  const session: Session = {
    id: randomUUID(),
    title: '命令',
    autoTitle: false,
    projectPath: 'D:\\工作\\命令',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: running
      ? {
          id: randomUUID(),
          connectionId,
          status: 'running',
          surface: 'chat',
          waiting: running === 'background' ? 'background' : undefined,
        }
      : null,
  };
  const sent: string[] = [];
  let sequence = 1;
  await page.routeWebSocket('ws://127.0.0.1:18895/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          version: running ? '0.1.19' : codex ? '0.1.16' : '0.0.1',
          ...(codex && { accountProvider: 'codex' }),
          ...(codex && supportsSteer && { codexSteer: true }),
          connectionId,
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
        });
        return;
      }
      if (message.type === 'session.subscribe')
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 1,
          lastSequence: running === 'background' ? 2 : 1,
          hasEarlier: false,
          events: [
            {
              sessionId: session.id,
              runId: randomUUID(),
              sequence: 1,
              createdAt: now,
              payload: {
                type: 'native.capabilities',
                account: {},
                models: [],
                commands: commands.map((command) => command.name),
                commandDetails: commands,
              },
            },
            ...(running === 'background'
              ? [
                  {
                    sessionId: session.id,
                    runId: session.activeRun!.id,
                    sequence: ++sequence,
                    createdAt: now,
                    payload: { type: 'codex.activity', shells: 1, agents: 2 },
                  },
                ]
              : []),
          ],
        });
      if (message.type.startsWith('codex.command.')) {
        if (message.type !== 'codex.command.view')
          sent.push(message.command ?? message.key ?? message.type);
        if (message.type !== 'codex.command.finish')
          send({
            type: 'codex.command.state',
            requestId: message.requestId,
            interactionId: connectionId,
            lines: ['Plugins', 'Browse plugins'],
            revision: 1,
            active: false,
            finished: false,
            submitted: true,
          });
      }
      if (message.type === 'message.send') {
        if (message.steerRunId) {
          expect(message.steerRunId).toBe(session.activeRun?.id);
          sent.push('steer:' + message.text);
        } else sent.push(message.text);
        if (codex && message.text.startsWith('/goal')) {
          const goal =
            message.text === '/goal clear'
              ? null
              : {
                  objective: '完成项目',
                  status: message.text === '/goal resume' ? 'active' : 'paused',
                };
          send({
            type: 'session.event',
            event: {
              sessionId: session.id,
              runId: randomUUID(),
              createdAt: now,
              sequence: ++sequence,
              payload: {
                type: 'native.notice',
                text: goal?.objective ?? '当前会话没有目标。',
                codexGoal: goal,
              },
            },
          });
        }
      }
      if (message.type.startsWith('terminal.') || message.type === 'run.cancel')
        sent.push(message.type);
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18895/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-slash-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  const expand = page.getByRole('button', { name: '展开会话列表', exact: true });
  if (await expand.isVisible()) await expand.click();
  await page
    .locator('.session-row')
    .filter({ hasText: session.title })
    .locator('.session-select')
    .click();
  return sent;
}

const box = (page: Page) => page.getByRole('textbox', { name: '消息' });
for (const running of [false, true]) {
  test(`Enter and the send button ${running ? 'steer the active turn' : 'start a turn'}`, async ({
    page,
  }) => {
    const sent = await open(page, true, running);
    const input = box(page);
    const button = page.getByRole('button', { name: '发送消息', exact: true });
    const prefix = running ? 'steer:' : '';
    await expect(page.getByRole('button', { name: /^即时补充/ })).toHaveCount(0);
    await expect(button).toBeDisabled();
    await input.fill('键盘发送');
    await input.press('Shift+Enter');
    await expect(input).toHaveValue('键盘发送\n');
    expect(sent).toEqual([]);
    await input.press('Enter');
    await expect(input).toHaveValue('');
    await input.fill('按钮发送');
    await button.click();
    await expect(input).toHaveValue('');
    expect(sent).toEqual([prefix + '键盘发送\n', prefix + '按钮发送']);
  });
}

test('an older service keeps queueing available without advertising steering', async ({ page }) => {
  const sent = await open(page, true, true, false);
  await expect(page.getByRole('button', { name: /^即时补充/ })).toHaveCount(0);
  await expect(box(page)).toHaveAttribute('placeholder', /升级服务端后可即时补充/);
  await box(page).fill('后续消息');
  await box(page).press('Enter');
  await expect.poll(() => sent).toEqual(['后续消息']);
  await box(page).fill('另一条后续消息');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect.poll(() => sent).toEqual(['后续消息', '另一条后续消息']);
});

test('Codex retains Shell and Agent badges while waiting and sends new input without steering', async ({
  page,
}) => {
  const sent = await open(page, true, 'background');
  const tasks = page.getByRole('status', { name: '运行中的任务' });
  await expect(tasks).toContainText('1 Shell');
  await expect(tasks).toContainText('2 Agents');
  await expect(page.locator('.background-tasks')).toContainText('Codex');
  await box(page).fill('后台任务还在跑时发送');
  await box(page).press('Enter');
  await expect.poll(() => sent).toEqual(['后台任务还在跑时发送']);
});
test('Codex goals can be reopened, resumed and cleared without opening or stopping a terminal', async ({
  page,
}) => {
  const sent = await open(page, true, true);
  await box(page).fill('/goal');
  await box(page).press('Enter');
  const panel = page.getByRole('dialog', { name: '会话目标' });
  await panel.getByRole('button', { name: /继续目标/ }).click();
  await expect(panel.getByRole('button', { name: '暂停目标' })).toBeVisible();
  await expect(page.getByRole('button', { name: '目标', exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: '关闭' }).click();
  await box(page).fill('/goal');
  await box(page).press('Enter');
  await panel.getByRole('button', { name: /清除目标/ }).click();
  await expect(panel.getByRole('status')).toHaveText('当前会话没有目标。');
  await panel.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByText('当前会话没有目标。', { exact: true })).toHaveCount(0);
  expect(sent).toEqual(['/goal', '/goal resume', '/goal', '/goal clear']);
});
test('Codex commands run from the composer and keep secondary interaction in the chat', async ({
  page,
}) => {
  const sent = await open(page, true);
  await box(page).fill('/');
  await expect(
    menu(page).getByRole('option', { name: /Codex CLI 中打开|VPS 上的完整命令菜单/ }),
  ).toHaveCount(0);
  await box(page).fill('/cwd');
  await box(page).press('Enter');
  await expect(page.locator('.codex-command-result')).toContainText('工作');
  await box(page).fill('/plugins');
  await box(page).press('Enter');
  const panel = page.getByRole('region', { name: '/plugins 命令操作' });
  await expect(panel.getByLabel('命令输出')).toContainText('Browse plugins');
  await panel.getByRole('button', { name: '↓' }).click();
  await panel.getByRole('button', { name: '确认' }).click();
  await panel.getByRole('button', { name: '收起' }).click();
  expect(sent).toEqual(['/plugins', 'down', 'enter']);
  await box(page).fill('/zzzz');
  await box(page).press('Enter');
  await expect(page.getByRole('alert')).toContainText('无法识别命令');
  expect(sent).toEqual(['/plugins', 'down', 'enter']);
});
const menu = (page: Page) => page.getByRole('listbox', { name: '会话命令' });
// Each option's name, without its argument hint and its description.
const names = (page: Page) =>
  menu(page)
    .getByRole('option')
    .evaluateAll((options) =>
      options.map((option) =>
        [...option.querySelector('span')!.childNodes]
          .filter((node) => !['SMALL', 'EM'].includes((node as Element).tagName))
          .map((node) => node.textContent)
          .join(''),
      ),
    );

test('a slash lists this window’s actions, then the everyday commands, then the rest', async ({
  page,
}) => {
  await open(page);
  await box(page).fill('/');
  await expect(menu(page)).toBeVisible();
  // Commands with a control of their own here, or that would change the CLI's session, are left to its terminal.
  expect(await names(page)).toEqual([
    '压缩上下文',
    '刷新原生状态',
    '/review',
    '/security-review',
    '/context',
    '/usage',
    '/my-skill',
  ]);
  await expect(menu(page).getByRole('option', { name: /\/review/ })).toContainText('<pr>');
  await expect(menu(page).getByRole('option', { name: /\/review/ })).toContainText('审查代码改动');
  await expect(menu(page).getByRole('option', { name: /\/my-skill/ })).toContainText(
    'Run my own skill',
  );
  await page.screenshot({ path: resolve('.local/screenshots/slash-commands.png') });
});

test('what follows the slash narrows the list, other names of a command included', async ({
  page,
}) => {
  await open(page);
  await box(page).fill('/co');
  expect(await names(page)).toEqual(['压缩上下文', '/context', '/usage']);
  await box(page).fill('/zz');
  await expect(menu(page)).toHaveCount(0);
});

test('Tab puts the picked command in the box without sending it', async ({ page }) => {
  const sent = await open(page);
  await box(page).fill('/rev');
  await box(page).press('Tab');
  await expect(box(page)).toHaveValue('/review ');
  await expect(box(page)).toBeFocused();
  await expect(menu(page)).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('Enter sends the picked command; the arrow keys pick another', async ({ page }) => {
  const sent = await open(page);
  await box(page).fill('/con');
  await box(page).press('Enter');
  await expect.poll(() => sent).toEqual(['/context']);
  await expect(box(page)).toHaveValue('');
  await box(page).fill('/');
  // Compacting needs a context to compact, which this session has none of yet: the first usable one is picked.
  await expect(menu(page).getByRole('option', { name: '压缩上下文' })).toBeDisabled();
  await expect(menu(page).getByRole('option', { selected: true })).toContainText('刷新原生状态');
  await box(page).press('ArrowDown');
  await expect(menu(page).getByRole('option', { selected: true })).toContainText('/review');
  await box(page).press('ArrowUp');
  await box(page).press('ArrowUp');
  await box(page).press('ArrowUp');
  await expect(menu(page).getByRole('option', { selected: true })).toContainText('/my-skill');
  await box(page).press('Enter');
  await expect.poll(() => sent).toEqual(['/context', '/my-skill']);
});

test('a click puts a command in the box, to be given its arguments', async ({ page }) => {
  const sent = await open(page);
  await box(page).fill('/');
  await menu(page)
    .getByRole('option', { name: /\/usage/ })
    .click();
  await expect(box(page)).toHaveValue('/usage ');
  await expect(box(page)).toBeFocused();
  expect(sent).toEqual([]);
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('Enter sends Codex input into the current turn', async ({ page }) => {
    const sent = await open(page, true, true);
    await box(page).fill('触屏补充');
    await box(page).press('Enter');
    await expect.poll(() => sent).toEqual(['steer:触屏补充']);
  });

  test('Enter starts a new line, and still picks a command from the menu', async ({ page }) => {
    const sent = await open(page);
    await box(page).fill('第一行');
    await box(page).press('Enter');
    await box(page).pressSequentially('第二行');
    await expect(box(page)).toHaveValue('第一行\n第二行');
    expect(sent).toEqual([]);
    await box(page).fill('/con');
    await box(page).press('Enter');
    await expect.poll(() => sent).toEqual(['/context']);
  });
});
