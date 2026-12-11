import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BgServiceManager } from '../electron/bg-manager.mjs';
import { startMcpRelay } from '../electron/mcp-relay.mjs';

test(
  'local stdio MCP accepts initialization and tool calls over Streamable HTTP',
  { timeout: 15000 },
  async (t) => {
    const script = `
    require('node:readline').createInterface({input:process.stdin}).on('line', (line) => {
      const f = JSON.parse(line);
      if (f.id === undefined) return;
      const result = f.method === 'initialize'
        ? {protocolVersion:f.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local-fixture',version:'1'}}
        : f.method === 'tools/list'
          ? {tools:[{name:'echo',inputSchema:{type:'object'}}]}
          : {content:[{type:'text',text:'local stdio reply'}]};
      console.log(JSON.stringify({jsonrpc:'2.0',id:f.id,result}));
    });`;
    const relay = await startMcpRelay({
      mcp: { name: 'fixture', path: '/mcp' },
      stdio: { command: process.execPath, args: ['-e', script] },
    });
    const client = new Client({ name: 'desk-test', version: '1' });
    t.after(async () => {
      await client.close();
      await relay.close();
    });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://${relay.host}:${relay.port}/mcp`),
    );
    await client.connect(transport);
    assert.equal((await client.listTools()).tools[0].name, 'echo');
    assert.deepEqual((await client.callTool({ name: 'echo' })).content, [
      { type: 'text', text: 'local stdio reply' },
    ]);
  },
);

const powershell = resolve('apps/desktop/vendor/pwsh/pwsh.exe');
test(
  'device-held service requires permission, retains its log and can be stopped',
  {
    timeout: 25000,
    skip: process.platform === 'win32' && !existsSync(powershell),
  },
  async (t) => {
    const baseDir = mkdtempSync(join(tmpdir(), 'cxdt-device-bg-'));
    let allowed = false;
    const manager = new BgServiceManager({
      baseDir,
      serviceUrl: 'wss://example.invalid/ws',
      binaries: { powershell, scriptDirectory: resolve('apps/desktop/electron') },
      allowStart: () => allowed,
      skipLoginEnv: true,
    });
    t.after(async () => {
      await manager.close();
      rmSync(baseDir, { recursive: true, force: true });
    });
    const windows = process.platform === 'win32';
    const request = {
      action: 'run',
      name: 'fixture',
      cwd: baseDir,
      shell: windows ? 'pwsh' : 'bash',
      command: windows
        ? 'Write-Output "ready"; Start-Sleep -Seconds 20'
        : 'printf "ready\\n"; sleep 20',
    };
    assert.equal((await manager.handleRequest(request)).code, 'disabled');
    allowed = true;
    const started = await manager.handleRequest(request);
    assert.ok(started.ok, JSON.stringify(started));
    assert.equal(manager.getOffer()[0].state, 'running');
    let output = '';
    for (let attempt = 0; attempt < 60 && !output.includes('ready'); attempt++) {
      await delay(100);
      output = (await manager.log('fixture')).log ?? '';
    }
    assert.match(output, /ready/);
    assert.ok((await manager.stop('fixture')).ok);
    assert.equal(manager.getOffer()[0].state, 'stopped');
  },
);
