import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

// An explicitly configured stdio MCP runs on this computer. Its HTTP endpoint is reached only through the
// corresponding forward; each MCP initialization owns its own stdio process.
export async function startMcpRelay(rule) {
  const sessions = new Map();
  const clients = new Set();
  let closed = false;
  const reply = (response, status, message) => {
    if (response.headersSent) return response.destroy();
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }));
  };
  const listener = createServer(async (request, response) => {
    if (request.url !== rule.mcp.path || request.headers.origin)
      return reply(response, 404, 'MCP endpoint not found');
    const id = request.headers['mcp-session-id'];
    const existing = typeof id === 'string' ? sessions.get(id) : undefined;
    if (existing) {
      await existing.http
        .handleRequest(request, response)
        .catch(() => reply(response, 502, 'MCP forwarding failed'));
      return;
    }
    if (id || request.method !== 'POST') return reply(response, 404, 'MCP session not found');
    let exchange;
    try {
      const buffers = [];
      let size = 0;
      for await (const buffer of request) {
        size += buffer.length;
        if (size > 1024 * 1024) return reply(response, 413, 'MCP initialize request too large');
        buffers.push(buffer);
      }
      const initial = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      if (!isInitializeRequest(initial)) return reply(response, 400, 'MCP initialize is required');
      if (closed || clients.size >= 12) return reply(response, 503, 'MCP relay unavailable');
      const stdio = new StdioClientTransport({ ...rule.stdio, stderr: 'ignore' });
      const http = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (key) => sessions.set(key, exchange),
      });
      let ending;
      function close() {
        ending ??= Promise.resolve().then(async () => {
          clients.delete(exchange);
          if (http.sessionId) sessions.delete(http.sessionId);
          await Promise.allSettled([http.close(), stdio.close()]);
        });
        return ending;
      }
      exchange = { http, close };
      clients.add(exchange);
      http.onclose = stdio.onclose = () => {
        void close();
      };
      http.onerror = stdio.onerror = () => {
        void close();
      };
      http.onmessage = (message) => void stdio.send(message).catch(close);
      stdio.onmessage = (message) => void http.send(message).catch(close);
      await stdio.start();
      const timeout = setTimeout(() => void close(), 20000).unref();
      response.once('close', () => clearTimeout(timeout));
      await http.handleRequest(request, response, initial);
    } catch {
      await exchange?.close();
      reply(response, 502, 'Could not start the configured stdio MCP');
    }
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  return {
    host: '127.0.0.1',
    port: listener.address().port,
    async close() {
      if (closed) return;
      closed = true;
      listener.close();
      listener.closeAllConnections();
      await Promise.allSettled([...clients].map((client) => client.close()));
    },
  };
}
