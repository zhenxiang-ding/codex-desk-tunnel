import { randomUUID } from 'node:crypto';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { questionServer, questionTool } from './codex-questions.ts';

export interface CodexItem {
  type: string;
  id: string;
  text?: string;
  summary?: string[];
  content?: { type: string; text?: string; path?: string; name?: string }[];
  command?: string;
  aggregatedOutput?: string;
  exitCode?: number;
  status?: string;
  changes?: unknown;
  tool?: string;
  server?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  query?: string;
  results?: unknown;
  contentItems?: unknown;
  path?: string;
  prompt?: string;
  agentsStates?: unknown;
  success?: boolean;
  review?: string;
  name?: string;
  output?: unknown;
  revisedPrompt?: string;
  savedPath?: string;
  failure?: unknown;
  durationMs?: number;
  agentPath?: string;
  agentThreadId?: string;
  kind?: string;
  fragments?: unknown;
}

const printed = (value: unknown) =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
// Keep every chunk inside the Desk wire limit, including JSON escaping and surrogate pairs.
function chunks(value: string, send: (text: string) => void) {
  for (let at = 0; at < value.length;) {
    let end = Math.min(at + 8192, value.length);
    if (end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1])) end--;
    send(value.slice(at, end));
    at = end;
  }
}

// Both the interactive CLI and structured chat report these same app-server items.
export class CodexItems {
  private ids = new Map<string, string>();
  private streamed = new Map<string, number>();
  private tools = new Set<string>();
  private outputLengths = new Map<string, number>();
  private emit: (payload: EventPayload) => void;
  readonly activity: { shells: Set<string>; agents: Set<string> };
  constructor(
    emit: (payload: EventPayload) => void,
    activity = { shells: new Set<string>(), agents: new Set<string>() },
  ) {
    this.emit = emit;
    this.activity = activity;
  }
  private trackActivity(item: CodexItem, done: boolean) {
    const { shells, agents } = this.activity;
    const before = [shells.size, agents.size];
    if (item.type === 'commandExecution') {
      if (item.status === 'inProgress' || (!done && !item.status)) shells.add(item.id);
      else shells.delete(item.id);
    }
    if (
      item.type === 'collabAgentToolCall' &&
      item.agentsStates &&
      typeof item.agentsStates === 'object'
    ) {
      for (const [threadId, value] of Object.entries(item.agentsStates)) {
        const { status } = (value ?? {}) as { status?: string };
        if (status === 'pendingInit' || status === 'running') agents.add(threadId);
        else if (status) agents.delete(threadId);
      }
    }
    if (item.type === 'subAgentActivity' && item.agentThreadId) {
      if (item.kind === 'started') agents.add(item.agentThreadId);
      else if (item.kind === 'completed' || item.kind === 'interrupted')
        agents.delete(item.agentThreadId);
    }
    if (before[0] !== shells.size || before[1] !== agents.size) this.publishActivity();
  }
  endAgent(threadId: string) {
    if (this.activity.agents.delete(threadId)) this.publishActivity();
  }
  private publishActivity() {
    this.emit({
      type: 'codex.activity',
      shells: this.activity.shells.size,
      agents: this.activity.agents.size,
    });
  }
  delta(id: string, type: 'text.delta' | 'thinking.delta', value: string) {
    if (!value) return;
    let messageId = this.ids.get(id);
    if (!messageId) this.ids.set(id, (messageId = randomUUID()));
    this.streamed.set(id, (this.streamed.get(id) ?? 0) + value.length);
    chunks(value, (text) => this.emit({ type, messageId: messageId!, text }));
  }
  tool(id: string, name: string, input: unknown) {
    if (this.tools.has(id)) return;
    this.tools.add(id);
    const value = printed(input);
    this.emit({
      type: 'tool.requested',
      toolId: id,
      name,
      input: value.length <= 8192 ? value : '',
      target: 'Linux',
    });
    if (value.length > 8192)
      chunks(value, (text) => this.emit({ type: 'tool.input.delta', toolId: id, text }));
  }
  output(id: string, value: string) {
    this.outputLengths.set(id, (this.outputLengths.get(id) ?? 0) + value.length);
    chunks(value, (text) => this.emit({ type: 'tool.output', toolId: id, stream: 'stdout', text }));
  }
  item(i: CodexItem, done: boolean) {
    if (i.type === 'mcpToolCall' && i.server === questionServer && i.tool === questionTool) return;
    this.trackActivity(i, done);
    if (['agentMessage', 'plan', 'reasoning'].includes(i.type)) {
      if (done) {
        const whole = (i.type === 'reasoning' ? i.summary?.join('\n') : i.text) ?? '';
        this.delta(
          i.id,
          i.type === 'reasoning' ? 'thinking.delta' : 'text.delta',
          whole.slice(this.streamed.get(i.id) ?? 0),
        );
      }
      return;
    }
    const fields: Record<string, [string, unknown, unknown]> = {
      commandExecution: ['Shell', i.command, i.aggregatedOutput],
      fileChange: ['文件修改', i.changes, i.changes],
      mcpToolCall: [
        (i.server ?? 'MCP') + ' / ' + (i.tool ?? '工具'),
        i.arguments,
        i.error ?? i.result,
      ],
      dynamicToolCall: [i.tool ?? '工具', i.arguments, i.contentItems],
      webSearch: ['网页搜索', i.query, i.results],
      imageView: ['查看图片', i.path, i.path],
      imageGeneration: [
        '生成图片',
        i.revisedPrompt ?? i.prompt,
        i.failure ?? i.savedPath ?? i.status,
      ],
      enteredReviewMode: ['开始审查', i.review, i.review],
      exitedReviewMode: ['审查结果', '', i.review],
      functionCallOutput: [i.name ?? '函数结果', '', i.output],
      subAgentActivity: ['子代理', i.agentPath, i.kind],
      sleep: ['等待', i.durationMs, i.status],
      hookPrompt: ['Hook', i.fragments, undefined],
      collabAgentToolCall: ['子代理 · ' + (i.tool ?? '任务'), i.prompt, i.agentsStates],
    };
    const entry = fields[i.type];
    if (!entry) return;
    this.tool(i.id, entry[0], entry[1]);
    if (!done) return;
    const value = printed(entry[2]);
    const streamed = this.outputLengths.get(i.id) ?? 0;
    if (value.length > 8192 && streamed < value.length) this.output(i.id, value.slice(streamed));
    this.emit({
      type: 'tool.result',
      toolId: i.id,
      status:
        i.status === 'declined'
          ? 'denied'
          : i.status === 'failed' || i.success === false || i.error
            ? 'failed'
            : 'completed',
      exitCode: i.exitCode ?? null,
      output: value.length <= 8192 && streamed <= value.length ? value : '',
    });
  }
}
