import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { CodexTokens } from '@cc-desk-tunnel/protocol';
import type { codexTerminal } from './codex-terminal.ts';

export interface RequestTiming {
  input: number;
  cached: number;
  output: number;
  ttftMs: number;
  durationMs?: number;
}

// A backend timing frame can arrive without a matching stderr token-count
// notification. The rollout still contains its authoritative response ID.
export interface ResponseTiming {
  ttftMs?: number;
  durationMs?: number;
  samplingMs?: number;
  preSamplingMs?: number;
}
function milliseconds(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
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
  responses = new Map<string, ResponseTiming>();

  begin(thread: string, turn: string) {
    this.thread = thread;
    this.turn = turn;
    this.engine = undefined;
    this.start = this.first = undefined;
    this.samples = [];
    this.pending = [];
    this.responses = new Map();
  }

  observe(line: string) {
    if (line.includes('\x1b')) line = stripVTControlCharacters(line);
    // The Responses WebSocket exposes engine timings even when /compact returns
    // only an encrypted item. Warm-up requests use the same connection.
    if (
      /^\S+\s+TRACE\s+codex_api::responses_websocket_timing: responses websocket timing /.test(line)
    ) {
      const [context, payload] = line.split(' payload=', 2);
      if (!this.thread || !context.includes(' warmup=false ') || !payload) return;
      try {
        const event = JSON.parse(JSON.parse(payload));
        if (event.type !== 'responsesapi.websocket_timing') return;
        const metrics = event.timing_metrics;
        if (!metrics) return;
        const scoped =
          context.includes(` thread_id="${this.thread}" `) &&
          context.includes(` turn_id="${this.turn}" `);
        const ttftMs = milliseconds(metrics.engine_service_ttft_total_ms);
        const durationMs = milliseconds(metrics.engine_service_total_ms);
        if (scoped && ttftMs !== undefined && durationMs !== undefined && durationMs >= ttftMs)
          this.engine = { ttftMs, durationMs };
        if (typeof metrics.response_id === 'string' && metrics.response_id.length > 0) {
          const timing: ResponseTiming = { ttftMs, durationMs };
          if (metrics.timing_scope === 'logical_turn') {
            const first = milliseconds(metrics.first_sampled_message_ttft_ms);
            const elapsed = milliseconds(metrics.total_turn_time_s);
            if (timing.ttftMs === undefined && first !== undefined) {
              timing.ttftMs = first;
              timing.durationMs = elapsed === undefined ? undefined : elapsed * 1000;
            }
            const engine = milliseconds(metrics.critical_path?.engine_iapi_total_ms);
            const sampling = milliseconds(metrics.critical_path?.sampling_and_stream_total_ms);
            if (
              metrics.num_engine_calls === 1 &&
              engine !== undefined &&
              sampling !== undefined &&
              sampling > 0 &&
              engine >= sampling
            ) {
              timing.samplingMs = sampling;
              timing.preSamplingMs = engine - sampling;
            }
          }
          const previous = this.responses.get(metrics.response_id);
          if (!previous && this.responses.size >= 256)
            this.responses.delete(this.responses.keys().next().value!);
          // Later frames for the same response can contain only a subset of the timings.
          this.responses.set(metrics.response_id, {
            ttftMs: timing.ttftMs ?? previous?.ttftMs,
            durationMs: timing.durationMs ?? previous?.durationMs,
            samplingMs: timing.samplingMs ?? previous?.samplingMs,
            preSamplingMs: timing.preSamplingMs ?? previous?.preSamplingMs,
          });
        }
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

  // stdout announces turn completion independently of the stderr receipt.
  // Capture the turn's buffers now, but match after the rollout identifies its requests.
  collector() {
    const samples = this.samples;
    const responses = this.responses;
    return async (requests: ReadonlyMap<string, CodexTokens>) => {
      const deadline = performance.now() + 1200;
      for (;;) {
        const pending = samples.slice();
        if (
          [...requests].every(
            ([id, usage]) => takeRequestTiming(pending, usage) || responses.get(id)?.ttftMs != null,
          ) ||
          performance.now() >= deadline
        )
          return { timings: samples.slice(), responses };
        await delay(25);
      }
    };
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
