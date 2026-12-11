import { useEffect, useState } from 'react';
import { localForwardSchema } from '@cc-desk-tunnel/protocol';
import type { LocalForward } from '@cc-desk-tunnel/protocol';
import { Page, Row } from './ui.tsx';

type State = Awaited<ReturnType<NonNullable<Window['desktop']>['forwards']>>;

export default function ForwardSettings() {
  const [current, setCurrent] = useState<State>();
  const [port, setPort] = useState('');
  const [host, setHost] = useState('127.0.0.1');
  const [target, setTarget] = useState('');
  const [transport, setTransport] = useState<'tcp' | 'http' | 'stdio'>('tcp');
  const [program, setProgram] = useState('');
  const [argumentsJson, setArgumentsJson] = useState('[]');
  const [cwd, setCwd] = useState('');
  const [mcpName, setMcpName] = useState('');
  const [mcpPath, setMcpPath] = useState('/mcp');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let open = true;
    const read = () =>
      void window.desktop!.forwards().then(
        (state) => {
          if (open) setCurrent(state);
        },
        (cause: Error) => {
          if (open) setError(cause.message);
        },
      );
    read();
    const timer = setInterval(read, 2000);
    return () => {
      open = false;
      clearInterval(timer);
    };
  }, []);
  async function save(rules: LocalForward[]) {
    setError('');
    setSaving(true);
    try {
      setCurrent(await window.desktop!.saveForwards(rules));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Page
      title="端口转发与本机 MCP"
      intro="服务端仅在回环地址上监听转发端口，并通过执行通道连接这里指定的目标。规则按服务保存。"
    >
      {!current?.supported && <p className="muted">请先通过支持 HTTP/2 执行通道的服务连接。</p>}
      {!!current?.rules.length && (
        <div className="card">
          {current.rules.map((rule) => {
            const state = current.state.find(({ id }) => id === rule.id);
            return (
              <Row
                key={rule.id}
                title={`端口 ${rule.port} → ${'stdio' in rule ? rule.stdio.command : `${rule.host}:${rule.targetPort}`}`}
                detail={[
                  rule.mcp && `MCP · desk_${rule.mcp.name}`,
                  state?.ready ? '已监听' : (state?.error ?? '等待连接'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <button
                  type="button"
                  className="button"
                  disabled={saving}
                  onClick={() => void save(current.rules.filter(({ id }) => id !== rule.id))}
                >
                  移除
                </button>
              </Row>
            );
          })}
        </div>
      )}
      <form
        className="dialog-form card"
        onSubmit={(event) => {
          event.preventDefault();
          let args: unknown = [];
          if (transport === 'stdio') {
            try {
              args = JSON.parse(argumentsJson);
            } catch {
              setError('参数必须是 JSON 字符串数组。');
              return;
            }
          }
          const rule = localForwardSchema.safeParse({
            id: crypto.randomUUID(),
            port: Number(port),
            ...(transport === 'stdio'
              ? { stdio: { command: program.trim(), args, cwd: cwd.trim() || undefined } }
              : { host: host.trim(), targetPort: Number(target) }),
            ...(transport !== 'tcp' && { mcp: { name: mcpName.trim(), path: mcpPath.trim() } }),
          });
          if (!rule.success) {
            setError('请填写有效的端口、主机名及 MCP 名称或路径。');
            return;
          }
          void save([...(current?.rules ?? []), rule.data]);
        }}
      >
        <label>
          类型
          <select
            value={transport}
            onChange={(e) => setTransport(e.target.value as typeof transport)}
          >
            <option value="tcp">TCP 端口转发</option>
            <option value="http">MCP · Streamable HTTP</option>
            <option value="stdio">MCP · stdio</option>
          </select>
        </label>
        <label>
          服务端回环端口
          <input
            type="number"
            required
            min={1}
            max={65535}
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
        </label>
        {transport === 'stdio' ? (
          <>
            <label>
              本机程序
              <input required value={program} onChange={(e) => setProgram(e.target.value)} />
            </label>
            <label>
              参数（JSON 字符串数组）
              <input
                required
                value={argumentsJson}
                onChange={(e) => setArgumentsJson(e.target.value)}
              />
            </label>
            <label>
              工作目录
              <input value={cwd} onChange={(e) => setCwd(e.target.value)} />
            </label>
          </>
        ) : (
          <>
            <label>
              本机可访问的主机
              <input required value={host} onChange={(e) => setHost(e.target.value)} />
            </label>
            <label>
              目标端口
              <input
                type="number"
                required
                min={1}
                max={65535}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
              />
            </label>
          </>
        )}
        {transport !== 'tcp' && (
          <>
            <label>
              MCP 名称
              <input required value={mcpName} onChange={(e) => setMcpName(e.target.value)} />
            </label>
            <label>
              Streamable HTTP 路径
              <input required value={mcpPath} onChange={(e) => setMcpPath(e.target.value)} />
            </label>
          </>
        )}
        <button type="submit" className="button primary" disabled={!current?.supported || saving}>
          添加并启用
        </button>
        {error && <p role="alert">{error}</p>}
      </form>
    </Page>
  );
}
