import { randomUUID } from 'node:crypto';
import type { CodexQuestions, EventPayload } from '@cc-desk-tunnel/protocol';
import { DomainError } from './errors.ts';

export const questionFeature = 'features.default_mode_request_user_input';
export const questionInstructions =
  'When the user asks for a choice dialog, or you need a decision before continuing, call the native request_user_input tool with the actual options and explanations. Wait for the answer before acting on that decision.';

export type PendingCodexQuestions = Map<
  string,
  {
    blocking: boolean;
    reply: (allowed: boolean, answers?: Record<string, string>) => void;
  }
>;

export function requestCodexAnswers(
  pending: PendingCodexQuestions,
  toolId: string,
  questions: CodexQuestions,
  blocking: boolean,
  signal: AbortSignal,
  emit: (event: EventPayload) => void,
  changed: () => void = () => {},
  answered?: Set<string>,
) {
  return new Promise<Record<string, string> | undefined>((resolve) => {
    if (signal.aborted) return resolve(undefined);
    const approvalId = randomUUID();
    const finish = (allowed: boolean, answers?: Record<string, string>, expired = false) => {
      if (!pending.delete(approvalId)) return;
      signal.removeEventListener('abort', expire);
      answered?.add(approvalId);
      emit({ type: 'approval.resolved', approvalId, allowed });
      emit({
        type: 'tool.result',
        toolId,
        status: expired ? 'cancelled' : 'completed',
        output: '',
        exitCode: null,
      });
      changed();
      resolve(answers);
    };
    const expire = () => finish(false, undefined, true);
    pending.set(approvalId, {
      blocking,
      reply: (allowed, answers) => {
        if (!allowed) return finish(false);
        const result = Object.fromEntries(
          questions.map(({ id, question, options, isOther }) => {
            const picked =
              answers && Object.hasOwn(answers, id)
                ? answers[id]
                : answers &&
                    Object.hasOwn(answers, question) &&
                    questions.filter((entry) => entry.question === question).length === 1
                  ? answers[question]
                  : undefined;
            const choice = options?.some(({ label }) => label === picked);
            if (!picked?.trim() || (!choice && options?.length && !isOther))
              throw new DomainError('question_invalid', '请为每道题提交一个可用的回答。');
            return [id, choice ? picked : picked.trim()];
          }),
        );
        finish(true, result);
      },
    });
    signal.addEventListener('abort', expire, { once: true });
    emit({ type: 'approval.requested', approvalId, toolId });
    changed();
  });
}

export function nativeQuestionResponse(questions: CodexQuestions, reply?: Record<string, string>) {
  return {
    answers: Object.fromEntries(
      questions.flatMap(({ id, options }) => {
        const answer = reply?.[id];
        if (!answer) return [];
        const choice = options?.some(({ label }) => label === answer);
        return [[id, { answers: [choice ? answer : `user_note: ${answer}`] }]];
      }),
    ),
  };
}
