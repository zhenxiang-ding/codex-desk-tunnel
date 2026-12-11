import { useEffect, useState } from 'react';
import type { ProxyClient } from './client.ts';
import { Page, Row, Switch } from './ui.tsx';

export default function BackgroundServices({
  client,
  browser,
}: {
  client: ProxyClient;
  browser: boolean;
}) {
  const [allowed, setAllowed] = useState(false);
  const [selected, setSelected] = useState<{ deviceId: string; name: string }>();
  const [log, setLog] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!browser && window.desktop?.backgroundPermission)
      void window.desktop
        .backgroundPermission()
        .then(setAllowed, (cause: Error) => setError(cause.message));
  }, [browser, client.state.connectionId]);
  const running = !!client.state.devices
    .find(({ id }) => selected?.deviceId === id)
    ?.bg?.some(({ name, state }) => selected?.name === name && state === 'running');
  useEffect(() => {
    if (!selected) return;
    let open = true;
    let reading = false;
    const refresh = async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await client.fetch({ type: 'bg.log', ...selected, tail: 200 });
        if (open) setLog(result.content);
      } catch (cause) {
        if (open) setError((cause as Error).message);
      } finally {
        reading = false;
      }
    };
    void refresh();
    const timer = running ? setInterval(() => void refresh(), 2000) : undefined;
    return () => {
      open = false;
      clearInterval(timer);
    };
  }, [client, selected, running]);
  const groups = client.state.devices.filter((device) => device.bg?.length);
  return (
    <Page title="后台服务" intro="项目电脑上的客户端持有进程。服务端断开或重启时，进程会继续运行。">
      {!browser && window.desktop?.backgroundPermission && (
        <div className="card">
          <Row
            title="允许在此电脑启动后台服务"
            detail="开启后，连接的服务可用 services 命令启动程序。退出桌面客户端会停止它持有的进程。"
          >
            <Switch
              label="允许在此电脑启动后台服务"
              checked={allowed}
              onChange={(enabled) => {
                void window
                  .desktop!.backgroundPermission(enabled)
                  .then(setAllowed, (cause: Error) => setError(cause.message));
              }}
            />
          </Row>
        </div>
      )}
      {!groups.length && <p className="muted">在线电脑上没有后台服务。</p>}
      {groups.map((device) => (
        <section className="card" key={device.id}>
          <h2 className="page-heading">{device.name}</h2>
          {device.bg?.map((service) => (
            <Row
              key={service.name}
              title={service.name}
              detail={`${service.state === 'running' ? '运行中' : service.state === 'stopped' ? '已停止' : '已退出'} · ${service.command}`}
            >
              <div className="dialog-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    setLog('');
                    setError('');
                    setSelected({ deviceId: device.id, name: service.name });
                  }}
                >
                  日志
                </button>
                {(service.state === 'running'
                  ? (['bg.stop'] as const)
                  : browser
                    ? []
                    : (['bg.restart', 'bg.rm'] as const)
                ).map((type) => (
                  <button
                    key={type}
                    type="button"
                    className="button"
                    onClick={() => {
                      setError('');
                      void client
                        .request({ type, deviceId: device.id, name: service.name })
                        .catch((cause: Error) => setError(cause.message));
                    }}
                  >
                    {type === 'bg.stop' ? '停止' : type === 'bg.restart' ? '重启' : '删除记录'}
                  </button>
                ))}
              </div>
            </Row>
          ))}
        </section>
      ))}
      {selected && (
        <pre className="bg-service-log" aria-label={`${selected.name} 日志`}>
          {log || '暂无输出'}
        </pre>
      )}
      {error && <p role="alert">{error}</p>}
    </Page>
  );
}
