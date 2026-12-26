import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { codexQuestionsSchema, type EventPayload } from '@cc-desk-tunnel/protocol';
import { CodexItems } from './codex-items.ts';
import {
  nativeQuestionResponse,
  questionServer,
  questionTool,
  type AskCodexQuestion,
} from './codex-questions.ts';

// Each app-server has its own loopback capability. A tool call waits on the existing approval
// channel and returns a tool result to the turn that invoked it.
export async function startCodexQuestionTool(
  ask: AskCodexQuestion,
  emit: (event: EventPayload) => void,
) {
  const path = '/' + randomUUID();
  const lifetime = new AbortController();
  const listener = createServer(async (request, response) => {
    if (request.url !== path || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }
    const mcp = new McpServer({ name: questionServer, version: '1.0.0' });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    const disconnected = new AbortController();
    response.once('close', () => {
      disconnected.abort();
      void mcp.close().catch(() => {});
    });
    mcp.registerTool(
      questionTool,
      {
        title: 'Ask the user in Desk Tunnel',
        description:
          'Show a choice dialog in the active conversation and wait for the user’s answer. Supply stable IDs, the question text, and the options in display order. Use this tool when a dialog is requested and request_user_input is unavailable.',
        inputSchema: { questions: codexQuestionsSchema },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ questions }, { signal }) => {
        const active = AbortSignal.any([lifetime.signal, disconnected.signal, signal]);
        if (active.aborted) throw active.reason;
        const toolId = randomUUID();
        const offered = questions.map((question) => ({
          ...question,
          isOther: question.isOther ?? true,
        }));
        new CodexItems(emit).tool(toolId, 'AskUserQuestion', {
          provider: 'codex',
          questions: offered,
        });
        const reply = await ask(toolId, offered, true, active);
        const result = nativeQuestionResponse(offered, reply);
        return {
          content: [{ type: 'text', text: JSON.stringify({ ...result, skipped: !reply }) }],
        };
      },
    );
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Codex 提问工具地址不可用。');
  const url = `http://127.0.0.1:${address.port}${path}`;
  return {
    args: [
      '-c',
      `mcp_servers.${questionServer}.url=${JSON.stringify(url)}`,
      '-c',
      `mcp_servers.${questionServer}.tool_timeout_sec=3600`,
    ],
    close() {
      lifetime.abort();
      listener.close();
      listener.closeAllConnections();
    },
  };
}
