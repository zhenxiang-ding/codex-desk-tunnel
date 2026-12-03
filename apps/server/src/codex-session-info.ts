import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { SessionStore } from './store.ts';
import type { CodexAccount } from './codex-account.ts';
import {
  takeRequestTiming,
  type CodexRequestTimings,
  type RequestTiming,
  type ResponseTiming,
} from './codex-request-timing.ts';
import {
  codexTokensSchema,
  type CodexTokens,
  type EventPayload,
  type TurnStats,
} from '@cc-desk-tunnel/protocol';

export const titlePrompt =
  'Give this conversation a short, searchable title in the user’s language. Summarize the specific topic or task in one line. Return only the title, without quotes or Markdown. Do not call tools.';

export function codexTitle(value: unknown) {
  if (typeof value !== 'string') return '';
  const line = value
    .trim()
    .split(/\r?\n/, 1)[0]
    .replace(/^#+\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length <= 120 ? line : line.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function tokens(raw: Record<string, unknown> | undefined) {
  return codexTokensSchema.safeParse({
    inputTokens: raw?.input_tokens,
    cachedInputTokens: raw?.cached_input_tokens,
    cacheWriteInputTokens: raw?.cache_write_input_tokens,
    outputTokens: raw?.output_tokens,
    reasoningOutputTokens: raw?.reasoning_output_tokens,
    totalTokens: raw?.total_tokens,
  });
}

// A completed compaction can precede its final usage notification on stdio.
// Read the CLI's persisted measurement, never estimate from the length of its summary.
export type CompactScope = {
  threadId: string;
  turnId: string;
  durationMs?: number;
  timings?: RequestTiming[];
  responses?: ReadonlyMap<string, ResponseTiming>;
  collectTimings?: ReturnType<CodexRequestTimings['collector']>;
};
export async function readCodexCompaction(path: string | null | undefined, scope?: CompactScope) {
  if (!path) return;
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let compacted = false;
  let reading;
  const requests = new Map<string, CodexTokens>();
  let firstTokenMs: number | null = null;
  let durationMs = scope?.durationMs;
  try {
    for await (const line of lines) {
      if (
        !line.includes('"compacted"') &&
        !line.includes('"token_count"') &&
        !(scope && (line.includes('"token_usage_record"') || line.includes('"task_complete"')))
      )
        continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (scope) {
        const request =
          record.type === 'token_usage_record'
            ? record.payload
            : record.type === 'compacted'
              ? record.payload?.latest_token_usage_record
              : undefined;
        if (
          request?.turn_id === scope.turnId &&
          request.thread_id === scope.threadId &&
          typeof request.response_id === 'string'
        ) {
          const usage = tokens(request.usage);
          if (usage.success) requests.set(request.response_id, usage.data);
        }
        const end = record.payload;
        if (
          record.type === 'event_msg' &&
          end?.type === 'task_complete' &&
          end.turn_id === scope.turnId
        ) {
          if (Number.isFinite(end.duration_ms) && end.duration_ms >= 0)
            durationMs = end.duration_ms;
          if (Number.isFinite(end.time_to_first_token_ms) && end.time_to_first_token_ms >= 0)
            firstTokenMs = end.time_to_first_token_ms;
        }
      }
      if (record.type === 'compacted') {
        compacted = true;
        reading = undefined;
      } else if (
        compacted &&
        record.type === 'event_msg' &&
        record.payload?.type === 'token_count'
      ) {
        const info = record.payload.info;
        const last = tokens(info?.last_token_usage),
          total = tokens(info?.total_token_usage);
        if (
          last.success &&
          total.success &&
          Number.isSafeInteger(info.model_context_window) &&
          info.model_context_window > 0
        )
          reading = {
            last: last.data,
            total: total.data,
            window: info.model_context_window as number,
          };
      }
    }
    let stats: TurnStats | undefined;
    if (requests.size) {
      const ttftMs = requests.size === 1 ? firstTokenMs : null;
      stats = {
        type: 'turn.stats',
        requests: requests.size,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        modelMs: durationMs ?? 0,
        ttftMs,
        outputPerSecond: null,
        partial: false,
      };
      const timing = (await scope?.collectTimings?.(requests)) ?? scope;
      const samples = timing?.timings?.slice() ?? [];
      let timed = 0,
        latency = 0,
        streamMs = 0,
        streamedTokens = 0,
        measuredMs = 0,
        durations = 0;
      let preSamplingMs = 0,
        estimates = 0;
      for (const [responseId, u] of requests) {
        const sample = takeRequestTiming(samples, u);
        const backend = timing?.responses?.get(responseId);
        const first = sample?.ttftMs ?? backend?.ttftMs;
        const ms = sample?.durationMs ?? backend?.durationMs;
        if (first !== undefined) {
          latency += first;
          timed++;
        } else if (backend?.preSamplingMs !== undefined) {
          preSamplingMs += backend.preSamplingMs;
          estimates++;
        }
        if (ms !== undefined) {
          measuredMs += ms;
          durations++;
        }
        const elapsed = ms ?? (requests.size === 1 ? durationMs : undefined);
        const stream =
          first !== undefined && elapsed !== undefined && elapsed > first
            ? elapsed - first
            : backend?.samplingMs;
        if (stream !== undefined && stream > 0) {
          streamMs += stream;
          streamedTokens += u.outputTokens;
        }
        stats.inputTokens += Math.max(
          0,
          u.inputTokens - u.cachedInputTokens - (u.cacheWriteInputTokens ?? 0),
        );
        stats.cacheReadTokens += u.cachedInputTokens;
        stats.cacheCreationTokens += u.cacheWriteInputTokens ?? 0;
        stats.outputTokens += u.outputTokens;
      }
      if (timed) stats.ttftMs = latency / timed;
      if (stats.ttftMs === null && estimates) stats.preSamplingMs = preSamplingMs / estimates;
      if (durations === requests.size) stats.modelMs = measuredMs;
      if (streamMs && streamedTokens) stats.outputPerSecond = (1000 * streamedTokens) / streamMs;
      else if (!timed && ttftMs !== null && stats.modelMs > ttftMs && stats.outputTokens)
        stats.outputPerSecond = (stats.outputTokens * 1000) / (stats.modelMs - ttftMs);
    }
    return { reading, stats };
  } catch {
    // Some threads have no local rollout or are still flushing it.
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

export async function compactedCodexUsage(path: string | null | undefined) {
  return (await readCodexCompaction(path))?.reading;
}

export async function restoreCodexSessionInfo(
  store: SessionStore,
  account: Pick<CodexAccount, 'threadInfo' | 'summarizeThread'>,
  updated: (id: string) => void,
  record: (id: string, runId: string, event: EventPayload, createdAt?: string) => void,
  closing: () => boolean,
) {
  const sessions = store.list();
  // Populate every sidebar row from local history before awaiting the first model response.
  const fallbackTitles = new Map<string, string>();
  for (const session of sessions) {
    if (!session.autoTitle || session.title !== '新会话') continue;
    const fallback = codexTitle(store.firstCodexPrompt(session.id));
    if (fallback && !closing()) {
      fallbackTitles.set(session.id, fallback);
      store.renameNative(session.id, fallback);
      updated(session.id);
    }
  }
  for (const session of sessions) {
    if (closing()) return;
    if (session.activeRun) continue;
    const id = session.id;
    const unnamed = session.autoTitle && session.title === '新会话';
    const compact = store.lastCodexEvent(id, 'native.compact');
    const usage = store.lastCodexEvent(id, 'codex.usage');
    const stale = compact && usage && usage.sequence < compact.sequence;
    if (!unnamed && !stale) continue;
    const fallback = fallbackTitles.get(id);
    const thread = store.codexThread(id);
    if (!thread) continue;
    try {
      const info = await account.threadInfo(thread);
      const reading = stale && (await compactedCodexUsage(info?.path));
      if (closing()) return;
      const current = store.get(id).session;
      if (current.activeRun || thread !== store.codexThread(id)) continue;
      if (
        reading &&
        usage?.payload.type === 'codex.usage' &&
        reading.total.totalTokens === usage.payload.total.totalTokens &&
        store.lastCodexEvent(id, 'codex.usage')?.sequence === usage.sequence &&
        store.lastCodexEvent(id, 'native.compact')?.sequence === compact.sequence
      )
        record(id, compact.runId, {
          type: 'codex.usage',
          contextOnly: true,
          model: usage.payload.model,
          threadId: thread,
          ...reading,
        });
      if (unnamed && current.autoTitle && info) {
        const name =
          codexTitle(info.name) ||
          codexTitle(await account.summarizeThread(thread)) ||
          codexTitle(info.preview);
        if (closing()) return;
        const latest = store.get(id).session;
        if (
          name &&
          latest.autoTitle &&
          !latest.activeRun &&
          latest.updatedAt === session.updatedAt &&
          latest.title === (fallback || '新会话')
        ) {
          store.renameNative(id, name);
          if (usage)
            record(id, usage.runId, { type: 'native.title', title: name }, latest.updatedAt);
          updated(id);
        }
      }
    } catch {
      // Deleted, unavailable or still loading threads can be reconciled on a later start.
    }
  }
}
