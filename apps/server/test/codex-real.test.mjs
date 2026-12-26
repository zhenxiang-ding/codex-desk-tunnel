import { CodexAccount } from '../src/codex-account.ts';
import { codexForkPoint } from '../src/codex-fork.ts';
import { SessionStore } from '../src/store.ts';
import { runCodexChat } from '../src/codex-chat.ts';
import { transcript } from '../../desktop/src/transcript.ts';
import { codexTerminalBridge } from '../src/codex-terminal-bridge.ts';
import { requestCodexAnswers } from '../src/codex-questions.ts';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
// Set CODEX_CLI_TEST_BIN to the pinned CLI executable. All model traffic goes to the loopback fixture.
test(
  'official Codex CLI config, chat, steering, background results and task plans',
  { skip: !process.env.CODEX_CLI_TEST_BIN, timeout: 100000 },
  async (t) => {
    const cli = resolve(process.env.CODEX_CLI_TEST_BIN),
      root = mkdtempSync(join(tmpdir(), 'cxdt-real-cli-')),
      cwd = join(root, 'work');
    mkdirSync(cwd);
    const skillDir = join(root, 'skills', 'desk-test-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: desk-test-skill\ndescription: A local test skill.\n---\nReport the result.\n',
    );
    let store;
    t.after(() => {
      store?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    });
    const env = {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      TEMP: root,
      TMP: root,
      USERPROFILE: root,
      HOME: root,
      CODEX_HOME: root,
      NO_PROXY: '127.0.0.1,localhost',
      LOCALAPPDATA: root,
      APPDATA: root,
    };
    const acc = new CodexAccount(
      () => {},
      () => spawn(cli, ['--no-daemon', 'app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] }),
    );
    try {
      const catalog = await acc.models();
      assert.ok(catalog.length > 0 && catalog.some((m) => m.supportedReasoningEfforts.length));
      const skills = await acc.skills(cwd);
      assert.ok(skills.some((s) => s.name === 'desk-test-skill' && s.path.endsWith('SKILL.md')));
      const initial = await acc.configuration();
      assert.equal(initial.approvals_reviewer, null);
      await acc.configuration({
        approval_policy: 'on-request',
        approvals_reviewer: 'user',
        sandbox_mode: 'workspace-write',
        'features.memories': true,
        tool_output_token_limit: 5000,
        model_reasoning_summary: 'concise',
        model_auto_compact_token_limit: 43210,
        model: 'gpt-test',
        model_reasoning_effort: 'low',
      });
      const settings = await acc.configuration();
      assert.equal(settings.approval_policy, 'on-request');
      assert.equal(settings.approvals_reviewer, 'user');
      assert.equal(settings.sandbox_mode, 'workspace-write');
      assert.equal(settings.model_auto_compact_token_limit, 43210);
      assert.equal(settings['features.memories'], true);
      assert.equal(settings.tool_output_token_limit, 5000);
      assert.equal(settings.model_reasoning_summary, 'concise');
      // Keep background memory jobs out of the subsequent two-response chat fixture.
      const reset = await acc.configuration({
        'features.memories': null,
        model_reasoning_summary: null,
      });
      assert.notEqual(reset['features.memories'], true);
      assert.equal(reset.tool_output_token_limit, 5000);
      assert.equal(
        (await acc.configuration({ model_auto_compact_token_limit: null }))
          .model_auto_compact_token_limit,
        null,
      );
    } finally {
      acc.stop();
    }
    let requests = 0;
    let beforeResponse;
    let nextTool;
    const planTools = [];
    let advertisedTools = [];
    let childMayReply;
    let releaseRunningShell;
    const inputs = [];
    const server = createServer(async (req, res) => {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      if (!req.url.endsWith('/responses')) {
        res.writeHead(404);
        res.end();
        return;
      }
      const payload = JSON.parse(Buffer.concat(body).toString());
      inputs.push(payload.input);
      advertisedTools = payload.tools ?? [];
      const call = ++requests;
      const scripted = nextTool ?? planTools.shift();
      const tool = typeof scripted === 'function' ? scripted(advertisedTools) : scripted;
      nextTool = undefined;
      if (childMayReply && JSON.stringify(inputs.at(-1).at(-1)).includes('CHILD_FIXTURE'))
        await childMayReply;
      if (releaseRunningShell && JSON.stringify(inputs.at(-1).at(-1)).includes('QUEUED_FIXTURE'))
        await releaseRunningShell();
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const response = {
        id: 'resp_' + call,
        object: 'response',
        model: 'gpt-test',
        created_at: 1,
        status: 'in_progress',
        output: [],
      };
      const item = {
        id: 'msg_' + call,
        type: 'message',
        role: 'assistant',
        content: [],
        status: 'in_progress',
      };
      const out = (type, data) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
      out('response.created', { response });
      const before = beforeResponse;
      beforeResponse = undefined;
      await before?.();
      if (tool) {
        const item = {
          type: 'function_call',
          id: 'tool_' + call,
          call_id: 'call_' + call,
          status: 'completed',
          ...tool,
        };
        out('response.output_item.added', { output_index: 0, item });
        out('response.output_item.done', { output_index: 0, item });
        out('response.completed', {
          response: { ...response, status: 'completed', output: [item] },
        });
        res.end();
        return;
      }
      out('response.output_item.added', { output_index: 0, item });
      const msg = 'structured response ' + call;
      out('response.output_text.delta', {
        output_index: 0,
        item_id: item.id,
        content_index: 0,
        delta: msg,
      });
      item.content = [{ type: 'output_text', text: msg }];
      item.status = 'completed';
      out('response.output_item.done', { output_index: 0, item });
      out('response.completed', {
        response: {
          ...response,
          status: 'completed',
          output: [item],
          usage: {
            input_tokens: 12,
            output_tokens: 3,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 2 },
            output_tokens_details: { reasoning_tokens: 1 },
          },
        },
      });
      res.end();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    try {
      const args = [
        '--no-daemon',
        '-c',
        'features.memories=false',
        '-c',
        'model_provider="fixture"',
        '-c',
        'model_providers.fixture.name="Fixture"',
        '-c',
        'model_providers.fixture.wire_api="responses"',
        '-c',
        'model_providers.fixture.base_url="http://127.0.0.1:' + server.address().port + '/v1"',
      ];
      let thread, usage;
      store = new SessionStore(join(root, 'proxy'));
      const device = { id: randomUUID(), name: 'fixture' };
      const source = store.create(randomUUID(), 'fixture', cwd, device);
      const messageIds = [randomUUID(), randomUUID()];
      for (let i = 1; i <= 2; i++) {
        const events = [];
        const saved = thread;
        const runId = randomUUID();
        const messageId = messageIds[i - 1];
        store.append(source.id, runId, {
          type: 'message.user',
          messageId,
          text: 'fixture turn ' + i,
          scenario: 'chat',
        });
        const result = await runCodexChat({
          runtime: { cwd, env, file: cli, args },
          thread,
          message: 'fixture turn ' + i,
          messageId,
          signal: AbortSignal.timeout(40000),
          bind: (id) => {
            thread = id;
          },
          usage: (t) => {
            usage = t;
          },
          approve: async () => false,
          emit: (e) => {
            events.push(e);
            store.append(source.id, runId, e);
          },
        });
        assert.equal(result, 'completed');
        if (saved) assert.equal(thread, saved);
        assert.match(
          events
            .filter((e) => e.type === 'text.delta')
            .map((e) => e.text)
            .join(''),
          new RegExp('structured response ' + i),
        );
      }
      assert.ok(usage?.totalTokens > 0);
      const controls = {};
      const steerId = randomUUID();
      const steeringText = 'include the steering fixture marker';
      const reports = [];
      const { promise: acknowledged, resolve: acknowledge } = Promise.withResolvers();
      beforeResponse = () => {
        controls.steer(steeringText, steerId);
        return acknowledged;
      };
      assert.equal(
        await runCodexChat({
          runtime: { cwd, env, file: cli, args },
          thread,
          message: 'begin a steerable turn',
          messageId: randomUUID(),
          goalControls: controls,
          signal: AbortSignal.timeout(10000),
          bind: (id) => assert.equal(id, thread),
          usage: () => {},
          approve: async () => false,
          emit: (event) => {
            if (event.type === 'message.delivery' && event.messageId === steerId)
              acknowledge(event.status);
          },
          reportTurn: (messageId) => reports.push(messageId),
        }),
        'completed',
      );
      assert.equal(await acknowledged, 'received');
      assert.ok(inputs.slice(2).some((input) => JSON.stringify(input).includes(steeringText)));
      assert.equal(reports.length, 1);
      const branching = new CodexAccount(
        () => {},
        () => spawn(cli, [...args, 'app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] }),
      );
      try {
        const native = await branching.forkTurns(thread);
        assert.equal(native.length, 3);
        for (const [point, through] of [
          [messageIds[0], true],
          [messageIds[1], false],
          [messageIds[0], false],
        ]) {
          const cut = codexForkPoint(store.snapshot(source.id).events, native, point, through);
          const forked = await branching.forkThread(thread, cwd, cut.boundary);
          assert.notEqual(forked, thread);
          const copy = store.fork(
            randomUUID(),
            source.id,
            randomUUID(),
            'fork',
            false,
            { device },
            cut.beforeSequence,
            forked,
            cut.excludedMessages,
          );
          assert.equal(store.codexThread(copy.id), forked);
          const retained = point === messageIds[0] && !through ? [] : [messageIds[0]];
          const kept = store
            .get(copy.id)
            .events.filter(({ payload }) => payload.type === 'message.user');
          assert.deepEqual(
            kept.map(({ payload }) => payload.messageId),
            retained,
          );
          assert.deepEqual(
            (await branching.forkTurns(forked)).map(({ id }) => id),
            retained.length ? [native[0].id] : [],
          );
          if (!through) continue;
          assert.equal(
            await runCodexChat({
              runtime: { cwd, env, file: cli, args },
              thread: forked,
              message: 'continue only the historical branch',
              messageId: randomUUID(),
              signal: AbortSignal.timeout(10000),
              bind: (id) => assert.equal(id, forked),
              usage: () => {},
              approve: async () => false,
              emit: () => {},
            }),
            'completed',
          );
          const context = JSON.stringify(inputs.at(-1));
          assert.match(context, /fixture turn 1/);
          assert.match(context, /structured response 1/);
          assert.doesNotMatch(context, /fixture turn 2|begin a steerable turn/);
        }
        assert.deepEqual(
          (await branching.forkTurns(thread)).map(({ id }) => id),
          native.map(({ id }) => id),
        );
      } finally {
        branching.stop();
      }
      const compactEvents = [];
      const compacted = await runCodexChat({
        runtime: { cwd, env, file: cli, args },
        thread,
        compact: true,
        message: '/compact',
        messageId: randomUUID(),
        signal: AbortSignal.timeout(40000),
        bind: (id) => assert.equal(id, thread),
        usage: () => {},
        approve: async () => false,
        emit: (e) => compactEvents.push(e),
      });
      assert.equal(compacted, 'completed');
      assert.ok(compactEvents.some((e) => e.type === 'native.compact'));
      // Closing a goal panel sends nothing. The same server-owned process
      // receives the next automatic turn and accepts controls between turns.
      async function goal(message, controlAfter, action) {
        const controls = {};
        const notices = [];
        let replies = 0;
        const result = await runCodexChat({
          runtime: { cwd, env, file: cli, args },
          thread,
          message,
          messageId: randomUUID(),
          goalControls: controls,
          signal: AbortSignal.timeout(20000),
          bind: (id) => assert.equal(id, thread),
          usage: () => {},
          approve: async () => false,
          emit: (event) => {
            if (event.type === 'native.notice' && event.codexGoal !== undefined)
              notices.push(event.codexGoal);
            if (event.type === 'text.delta' && ++replies === controlAfter)
              controls.goal({ kind: action }, randomUUID());
          },
        });
        assert.equal(result, 'completed');
        return notices.at(-1);
      }
      assert.equal((await goal('/goal finish the fixture', 2, 'pause')).status, 'paused');
      assert.equal((await goal('/goal')).objective, 'finish the fixture');
      assert.equal(await goal('/goal resume', 1, 'clear'), null);
      assert.equal(await goal('/goal'), null);
      const delivered = Promise.withResolvers();
      const finished = Promise.withResolvers();
      const answeredInDesktop = Promise.withResolvers();
      const remoteInput = randomUUID();
      const bridge = await codexTerminalBridge({ cwd, env, file: cli, args }, (line, fromCli) => {
        if (fromCli) return;
        const { id, method, params } = JSON.parse(line);
        if (method === 'item/started' && params.item?.clientId === remoteInput)
          delivered.resolve(params.item);
        if (method === 'turn/completed' && params.threadId === thread)
          finished.resolve(params.turn.status);
        if (method === 'item/tool/requestUserInput' && params.threadId === thread)
          bridge.answerQuestion(id, { answers: { route: { answers: ['Draft, then review'] } } });
        if (method === 'serverRequest/resolved' && params.threadId === thread)
          answeredInDesktop.resolve(params.requestId);
      });
      const socket = new WebSocket(bridge.args[1], {
        headers: { Authorization: 'Bearer ' + bridge.env.CXDT_TUI_TOKEN },
      });
      try {
        await once(socket, 'open');
        async function rpc(id, method, params) {
          const result = new Promise((done, reject) => {
            const read = (raw) => {
              const frame = JSON.parse(raw.toString());
              if (frame.id !== id) return;
              socket.off('message', read);
              if (frame.error) reject(Error(frame.error.message));
              else done(frame.result);
            };
            socket.on('message', read);
          });
          socket.send(JSON.stringify({ id, method, params }));
          return result;
        }
        await rpc(1, 'initialize', {
          clientInfo: { name: 'test_tui', version: '1' },
          capabilities: { experimentalApi: true },
        });
        socket.send(JSON.stringify({ method: 'initialized' }));
        await rpc(2, 'thread/resume', {
          threadId: thread,
          excludeTurns: true,
          config: { 'features.default_mode_request_user_input': true },
        });
        nextTool = {
          name: 'request_user_input',
          arguments: JSON.stringify({
            questions: [
              {
                id: 'route',
                header: 'Route',
                question: 'Which route?',
                options: [
                  { label: 'Draft, then review', description: 'Review first' },
                  { label: 'Archive', description: 'Keep it for later' },
                ],
              },
            ],
          }),
        };
        const text = '! literal input from another client';
        await bridge.request('thread/queue/add', {
          threadId: thread,
          clientUserMessageId: remoteInput,
          input: [{ type: 'text', text }],
        });
        const item = await delivered.promise;
        assert.ok(item.content.some((part) => part.text === text));
        assert.equal(await finished.promise, 'completed');
        assert.notEqual(await answeredInDesktop.promise, undefined);
        assert.match(
          JSON.stringify(inputs.at(-1).findLast(({ type }) => type === 'function_call_output')),
          /Draft, then review/,
        );
      } finally {
        socket.terminate();
        bridge.close();
      }
      for (const kind of ['shell', 'agent', 'cancelled-shell']) {
        const shell = kind !== 'agent';
        const cancel = kind === 'cancelled-shell';
        const controller = new AbortController();
        const child = Promise.withResolvers();
        const taskCwd = join(root, kind);
        mkdirSync(taskCwd);
        const bindings = [];
        const waiting = [];
        const prompt = `start background ${kind} fixture`;
        const messageId = randomUUID();
        const queuedId = randomUUID();
        const events = [{ type: 'message.user', messageId, text: prompt, scenario: 'chat' }];
        const requestStart = requests;
        const inbox = { unsent: new Map(), awaiting: new Map() };
        const shellEnded = Promise.withResolvers();
        let shellEndedDuringReply = false;
        const releaseFile = `release-${kind}`;
        const shellCommand =
          process.platform === 'win32'
            ? `while (!(Test-Path '${releaseFile}')) { Start-Sleep -Milliseconds 100 }; Write-Output SHELL_RESULT_FIXTURE`
            : `while [ ! -f ${releaseFile} ]; do sleep 0.1; done; printf SHELL_RESULT_FIXTURE`;
        nextTool = shell
          ? {
              name: 'exec_command',
              arguments: JSON.stringify({ cmd: shellCommand, yield_time_ms: 100 }),
            }
          : {
              name: 'spawn_agent',
              namespace: 'multi_agent_v1',
              arguments: JSON.stringify({ message: 'CHILD_FIXTURE' }),
            };
        childMayReply = kind === 'agent' ? child.promise : undefined;
        if (kind === 'shell') {
          releaseRunningShell = async () => {
            writeFileSync(join(taskCwd, releaseFile), 'ready');
            await shellEnded.promise;
            shellEndedDuringReply = true;
          };
        }
        try {
          assert.equal(
            await runCodexChat({
              runtime: { cwd: taskCwd, env, file: cli, args },
              message: prompt,
              messageId,
              inbox,
              choice: { approval: 'full-access' },
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
              bind: (id) => bindings.push(id),
              usage: () => {},
              approve: async () => false,
              emit: (event) => {
                events.push(event);
                if (event.type === 'tool.result' && event.exitCode === 0) shellEnded.resolve();
              },
              waiting: (background) => {
                waiting.push(background);
                if (!background) return;
                if (cancel) controller.abort();
                else if (shell) {
                  events.push({
                    type: 'message.user',
                    messageId: queuedId,
                    text: 'QUEUED_FIXTURE',
                    scenario: 'chat',
                    queuedFollowUp: true,
                  });
                  inbox.unsent.set(queuedId, 'QUEUED_FIXTURE');
                  inbox.flush();
                } else child.resolve();
              },
            }),
            cancel ? 'cancelled' : 'completed',
          );
        } finally {
          child.resolve();
          childMayReply = undefined;
          shellEnded.resolve();
          releaseRunningShell = undefined;
        }
        assert.deepEqual(waiting, kind === 'shell' ? [true, false] : [true]);
        assert.equal(bindings.length, 1);
        const activity = events.filter(({ type }) => type === 'codex.activity');
        assert.ok(activity.some((event) => event[shell ? 'shells' : 'agents'] === 1));
        assert.equal(requests - requestStart, kind === 'shell' ? 3 : kind === 'agent' ? 3 : 2);
        assert.doesNotMatch(
          JSON.stringify(inputs.slice(requestStart)),
          /desk_background_tasks|Background work from this conversation/,
        );
        if (cancel) continue;
        assert.deepEqual(activity.at(-1), { type: 'codex.activity', shells: 0, agents: 0 });
        assert.equal(
          events.filter(({ type, status }) => type === 'message.delivery' && status === 'received')
            .length,
          shell ? 2 : 1,
        );
        assert.equal(events.filter(({ type }) => type === 'text.delta').length, shell ? 2 : 1);
        if (shell) {
          assert.equal(shellEndedDuringReply, true);
          const timeline = transcript(
            events.map((payload, index) => ({
              payload,
              runId: 'test-run',
              sessionId: 'test-session',
              sequence: index + 1,
              createdAt: new Date(1000 + index).toISOString(),
            })),
          );
          const tool = timeline.findIndex(({ kind, name }) => kind === 'tool' && name === 'Shell');
          const queued = timeline.findIndex(({ id }) => id === queuedId);
          assert.ok(tool > 0 && tool < queued);
          assert.equal(timeline[tool].exitCode, 0);
          assert.match(timeline[tool].output, /SHELL_RESULT_FIXTURE/);
        }
      }
      const planCwd = join(root, 'plan');
      mkdirSync(planCwd);
      for (const statuses of [
        ['in_progress', 'pending'],
        ['completed', 'in_progress'],
        ['completed', 'completed'],
      ]) {
        planTools.push({
          name: 'update_plan',
          arguments: JSON.stringify({
            plan: ['Read configuration', 'Check changes'].map((step, index) => ({
              step,
              status: statuses[index],
            })),
          }),
        });
      }
      const plans = [];
      let planThread;
      assert.equal(
        await runCodexChat({
          runtime: { cwd: planCwd, env, file: cli, args },
          message: 'Track this work in steps',
          messageId: randomUUID(),
          signal: AbortSignal.timeout(10000),
          bind: (id) => {
            planThread = id;
          },
          usage: () => {},
          approve: async () => false,
          emit: (event) => {
            if (event.type === 'codex.plan') plans.push(event.steps);
          },
        }),
        'completed',
      );
      assert.deepEqual(
        plans.map((steps) => steps.map(({ status }) => status)),
        [
          ['inProgress', 'pending'],
          ['completed', 'inProgress'],
          ['completed', 'completed'],
        ],
      );
      assert.deepEqual(
        plans[0].map(({ step }) => step),
        ['Read configuration', 'Check changes'],
      );
      assert.ok(advertisedTools.some(({ name }) => name === 'update_plan'));
      const planAccount = new CodexAccount(
        () => {},
        () =>
          spawn(cli, [...args, 'app-server'], {
            cwd: planCwd,
            env,
            stdio: ['pipe', 'pipe', 'ignore'],
          }),
      );
      try {
        assert.equal(
          (await planAccount.terminalConfiguration(planCwd)).enableTaskPlanByDefault,
          true,
        );
        appendFileSync(join(root, 'config.toml'), '\n[tools.update_plan]\nenabled = false\n');
        assert.equal(
          (await planAccount.terminalConfiguration(planCwd)).enableTaskPlanByDefault,
          false,
        );
        assert.equal(
          await runCodexChat({
            runtime: { cwd: planCwd, env, file: cli, args },
            thread: planThread,
            message: 'Use the saved settings',
            messageId: randomUUID(),
            signal: AbortSignal.timeout(10000),
            bind: (id) => assert.equal(id, planThread),
            usage: () => {},
            approve: async () => false,
            emit: () => {},
          }),
          'completed',
        );
        assert.ok(!advertisedTools.some(({ name }) => name === 'update_plan'));
      } finally {
        planAccount.stop();
      }
      const questionCwd = join(root, 'question');
      mkdirSync(questionCwd);
      const choices = [
        'Preview locally',
        'Preview, then publish',
        'Publish as a draft',
        'Postpone',
      ];
      const options = choices.map((label, index) => ({ label, description: `Route ${index + 1}` }));
      nextTool = {
        name: 'request_user_input',
        arguments: JSON.stringify({
          questions: [
            { id: 'route', header: 'Route', question: 'Which route?', options },
            {
              id: 'note',
              header: 'Note',
              question: 'Which route?',
              options,
              isOther: true,
              isSecret: true,
            },
          ],
        }),
      };
      let questionRequest;
      const questionEvents = [];
      assert.equal(
        await runCodexChat({
          runtime: { cwd: questionCwd, env, file: cli, args },
          message: 'Ask which route to use',
          messageId: randomUUID(),
          signal: AbortSignal.timeout(10000),
          bind: () => {},
          usage: () => {},
          approve: async () => false,
          ask: async (_, questions, blocking) => {
            questionRequest = { questions, blocking };
            return { route: choices[1], note: 'Use the test environment' };
          },
          emit: (event) => questionEvents.push(event),
        }),
        'completed',
      );
      assert.ok(questionRequest, JSON.stringify({ advertisedTools, lastInput: inputs.at(-1) }));
      assert.equal(questionRequest.blocking, false);
      assert.deepEqual(
        questionRequest.questions.map(({ id }) => id),
        ['route', 'note'],
      );
      assert.deepEqual(questionRequest.questions[0].options, options);
      const answer = inputs.at(-1).findLast(({ type }) => type === 'function_call_output');
      assert.match(JSON.stringify(answer), /Preview, then publish/);
      assert.match(JSON.stringify(answer), /user_note: Use the test environment/);
      assert.doesNotMatch(JSON.stringify(questionEvents), /Use the test environment/);

      // A resumed conversation with the built-in question tool disabled can still ask through a real MCP call.
      // The model receives the choice in that call's output, with the original prompt as the only new user item.
      let previousThread;
      assert.equal(
        await runCodexChat({
          runtime: { cwd: questionCwd, env, file: cli, args },
          message: 'Prepare an existing thread for the question fixture',
          messageId: randomUUID(),
          signal: AbortSignal.timeout(15000),
          bind: (id) => {
            previousThread = id;
          },
          usage: () => {},
          approve: async () => false,
          emit: () => {},
        }),
        'completed',
      );

      let advertisedQuestion;
      nextTool = (tools) => {
        for (const definition of tools) {
          if (definition.name?.endsWith('__ask_user'))
            advertisedQuestion = { name: definition.name };
          else if (definition.tools?.some(({ name }) => name === 'ask_user'))
            advertisedQuestion = { name: 'ask_user', namespace: definition.name };
        }
        if (advertisedQuestion)
          return {
            ...advertisedQuestion,
            arguments: JSON.stringify({
              questions: [{ id: 'choice', question: 'What now?', options }],
            }),
          };
      };
      const mcpEvents = [];
      const pendingQuestions = new Map();
      const choose = 'Let me choose a route using the connected tool';
      const first = inputs.length;
      assert.equal(
        await runCodexChat({
          runtime: {
            cwd: questionCwd,
            env,
            file: cli,
            args: [...args, '-c', 'features.default_mode_request_user_input=false'],
          },
          thread: previousThread,
          message: choose,
          messageId: randomUUID(),
          signal: AbortSignal.timeout(15000),
          bind: (id) => assert.equal(id, previousThread),
          usage: () => {},
          approve: async () => false,
          ask: (_id, questions, blocking, signal) => {
            assert.equal(blocking, true);
            assert.deepEqual(questions[0].options, options);
            assert.equal(questions[0].isOther, true);
            return requestCodexAnswers(
              pendingQuestions,
              _id,
              questions,
              blocking,
              signal,
              (event) => {
                mcpEvents.push(event);
                if (event.type === 'approval.requested') {
                  setImmediate(() => {
                    assert.equal(inputs.length, first + 1);
                    pendingQuestions.get(event.approvalId).reply(true, { choice: choices[2] });
                  });
                }
              },
            );
          },
          emit: (event) => mcpEvents.push(event),
        }),
        'completed',
      );
      assert.ok(
        advertisedQuestion,
        JSON.stringify(
          advertisedTools.map(({ type, name, tools }) => ({
            type,
            name,
            tools: tools?.map(({ name }) => name),
          })),
        ),
      );
      const calls = inputs.slice(first);
      assert.equal(calls.length, 2);
      const toolResult = calls[1].findLast(({ type }) => type === 'function_call_output');
      assert.match(JSON.stringify(toolResult), /Publish as a draft/);
      assert.equal(pendingQuestions.size, 0);
      assert.equal(mcpEvents.filter(({ type }) => type === 'approval.resolved').length, 1);
      const userItems = (input) => input.filter(({ role }) => role === 'user');
      assert.deepEqual(userItems(calls[1]), userItems(calls[0]));
      assert.match(JSON.stringify(userItems(calls[1]).at(-1)), /Let me choose a route/);
      assert.deepEqual(
        mcpEvents.filter(({ type }) => type === 'tool.requested').map(({ name }) => name),
        ['AskUserQuestion'],
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);
