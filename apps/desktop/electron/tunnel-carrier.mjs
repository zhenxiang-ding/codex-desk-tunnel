import http2 from 'node:http2';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createWebSocketStream } from 'ws';
import { TUNNEL_CLOSE } from '@cc-desk-tunnel/protocol';

// The device receives one CONNECT per logical connection on its authenticated carrier.
export function openCarrier(offer, reach, dial, fatal, { heartbeatMs = 15000 } = {}) {
  const abort = new AbortController();
  let current;
  let lastError;
  const locals = new Set();
  const serve = async (stream, headers) => {
    stream.on('error', () => {});
    let target;
    try {
      target = headers[':method'] === 'CONNECT' ? await reach(headers[':authority']) : undefined;
    } catch {
      if (!stream.destroyed) stream.respond({ ':status': 502 }, { endStream: true });
      return;
    }
    if (stream.closed || stream.destroyed) return;
    if (!target || locals.size >= 128) {
      stream.respond({ ':status': target ? 503 : 404 }, { endStream: true });
      return;
    }
    const local = connect({ host: target.host, port: target.port, allowHalfOpen: true });
    locals.add(local);
    local.on('error', () => stream.destroy());
    local.once('connect', () => {
      if (stream.destroyed) return local.destroy();
      stream.respond({ ':status': 200 });
      local.pipe(stream);
      stream.pipe(local);
    });
    stream.once('close', () => {
      if (!stream.readableEnded || stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR)
        local.destroy();
    });
    local.once('close', () => {
      locals.delete(local);
      if (!stream.closed) {
        const timer = setTimeout(() => stream.destroy(), 10000).unref();
        stream.once('close', () => clearTimeout(timer));
      }
    });
  };
  async function session(ws) {
    const duplex = createWebSocketStream(ws);
    duplex.on('error', () => ws.terminate());
    ws.send(
      JSON.stringify({
        type: 'tunnel.carrier',
        connectionId: offer.connectionId,
        secret: offer.secret,
      }),
    );
    const carrier = http2.performServerHandshake(duplex, {
      settings: { initialWindowSize: 256 * 1024 },
    });
    current = { ws, carrier };
    carrier.on('stream', serve);
    carrier.on('error', () => ws.terminate());
    let missed = 0;
    ws.on('pong', () => {
      missed = 0;
    });
    const ping = setInterval(() => {
      if (missed++ >= 2) ws.terminate();
      else if (ws.readyState === 1) ws.ping();
    }, heartbeatMs).unref();
    return new Promise((resolve) => {
      ws.once('close', (code) => {
        clearInterval(ping);
        carrier.destroy();
        if (current?.ws === ws) current = undefined;
        resolve(code);
      });
    });
  }
  async function keep() {
    let retry = 200;
    while (!abort.signal.aborted) {
      try {
        const ws = await dial();
        if (abort.signal.aborted) return ws.terminate();
        lastError = undefined;
        const code = await session(ws);
        if (code === TUNNEL_CLOSE.refused) return fatal('HTTP/2 执行通道验证失败。');
        retry = 200;
      } catch (error) {
        lastError = error;
        if (error?.fatal) return fatal(error.message);
        retry = Math.min(5000, retry * 2);
      }
      await delay(retry, undefined, { signal: abort.signal, ref: false }).catch(() => {});
    }
  }
  void keep();
  return {
    close() {
      abort.abort();
      for (const socket of locals) socket.destroy();
      current?.carrier.destroy();
      current?.ws.terminate();
    },
    get lastError() {
      return lastError;
    },
  };
}
