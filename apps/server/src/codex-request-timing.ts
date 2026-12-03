import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CodexTokens } from '@cc-desk-tunnel/protocol';
import type { codexTerminal } from './codex-terminal.ts';

export interface RequestTiming {
  input: number;
  cached: number;
  output: number;
  ttftMs: number;
  durationMs?: number;
}

// The completion log and the app-server usage event describe the same request on
// separate pipes. Match their counters, keeping equal-sized requests in order.
export function takeRequestTiming(samples: RequestTiming[], usage: CodexTokens) {
  const index = samples.findIndex(
    (s) =>
      s.input === usage.inputTokens &&
      s.cached === usage.cachedInputTokens &&
      s.output === usage.outputTokens,
  );
  if (index >= 0) return samples.splice(index, 1)[0];
}

export class CodexRequestTimings {
  private thread?: string;
  private turn?: string;
  private engine?: { ttftMs: number; durationMs: number };
  private start?: number;
  private first?: number;
  private samples: RequestTiming[] = [];
  private pending: RequestTiming[] = [];

  begin(thread: string, turn: string) {
    this.thread = thread;
    this.turn = turn;
    this.engine = undefined;
    this.start = this.first = undefined;
    this.samples = [];
    this.pending = [];
  }

  observe(line: string) {
    // The Responses WebSocket exposes engine timings even when /compact returns
    // only an encrypted item. Warm-up requests use the same connection.
    if (
      /^\S+\s+TRACE\s+codex_api::responses_websocket_timing: responses websocket timing /.test(line)
    ) {
      const [context, payload] = line.split(' payload=', 2);
      if (
        !this.thread ||
        !context.includes(` thread_id="${this.thread}" `) ||
        !context.includes(` turn_id="${this.turn}" `) ||
        !context.includes(' warmup=false ') ||
        !payload
      )
        return;
      try {
        const event = JSON.parse(JSON.parse(payload));
        if (event.type !== 'responsesapi.websocket_timing') return;
        const ms = (key: string) => {
          const v = event.timing_metrics?.[key];
          return typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
        };
        const ttftMs = ms('engine_service_ttft_total_ms'),
          durationMs = ms('engine_service_total_ms');
        if (
          Number.isFinite(ttftMs) &&
          ttftMs >= 0 &&
          Number.isFinite(durationMs) &&
          durationMs >= ttftMs
        )
          this.engine = { ttftMs, durationMs };
      } catch {
        /* Older CLI versions can omit the timing payload. */
      }
      return;
    }
    // Accept the CLI's tracing record, never a tool's output or a quoted log field.
    const header =
      /^\S+\s+INFO\s+codex_otel\.log_only: event\.name="codex\.(api_request|websocket_request|sse_event|websocket_event)" /.exec(
        line,
      );
    if (!header || !this.thread || !line.includes(' conversation.id=' + this.thread + ' ')) return;
    const at = Date.parse(/ event\.timestamp=(\S+)/.exec(line)?.[1] ?? '');
    if (!Number.isFinite(at)) return;
    const field = (key: string) => {
      const match = new RegExp(' ' + key + '=(\\d+)(?: |$)').exec(line);
      return match ? Number(match[1]) : undefined;
    };
    if (header[1].endsWith('_request')) {
      if (
        header[1] === 'api_request' &&
        !/ endpoint="(?:[^"]*\/)?responses(?:\/compact)?"(?: |$)/.test(line)
      )
        return;
      this.first = undefined;
      this.engine = undefined;
      const elapsed = field('duration_ms');
      this.start = elapsed === undefined ? undefined : at - elapsed;
      return;
    }
    const kind = / event\.kind=(\S+)/.exec(line)?.[1];
    if (line.includes(' error.message=') || kind === 'response.failed') {
      this.start = this.first = undefined;
      this.engine = undefined;
      return;
    }
    if (kind?.startsWith('response.') && kind.endsWith('.delta')) this.first ??= at;
    if (kind !== 'response.completed') return;
    const input = field('input_token_count'),
      output = field('output_token_count');
    if (input === undefined || output === undefined) return; // transport marker precedes usage
    const clientTtft = field('ttft_ms');
    const engine = clientTtft === undefined ? this.engine : undefined;
    const durationMs =
      engine?.durationMs ?? (this.start === undefined ? undefined : at - this.start);
    const ttftMs =
      clientTtft ??
      engine?.ttftMs ??
      (this.first !== undefined && this.start !== undefined ? this.first - this.start : undefined);
    if (ttftMs !== undefined && ttftMs >= 0) {
      const sample = {
        input,
        cached: field('cached_token_count') ?? 0,
        output,
        ttftMs,
        durationMs: durationMs !== undefined && durationMs >= ttftMs ? durationMs : undefined,
      };
      for (const list of [this.pending, this.samples]) {
        if (list.length >= 256) list.shift();
        list.push(sample);
      }
    }
    this.start = this.first = undefined;
    this.engine = undefined;
  }

  take(usage: CodexTokens) {
    return takeRequestTiming(this.pending, usage);
  }

  snapshot() {
    return this.samples.slice();
  }
}

// Read native timing metadata directly from this child, including hidden compact
// streams. No external collector is needed and the user's exporter is preserved.
export function spawnTimedCodex(
  runtime: Pick<ReturnType<typeof codexTerminal>, 'file' | 'args' | 'cwd'> & {
    env: NodeJS.ProcessEnv;
  },
  timings: CodexRequestTimings,
) {
  const child = spawn(
    runtime.file,
    [...runtime.args, '-c', 'otel.log_sse_deltas=true', 'app-server'],
    {
      cwd: runtime.cwd,
      env: {
        ...runtime.env,
        RUST_LOG: [
          runtime.env.RUST_LOG || 'warn',
          'codex_otel.log_only=info',
          'codex_api::responses_websocket_timing=trace',
        ].join(','),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) =>
    timings.observe(line),
  );
  return child;
}
