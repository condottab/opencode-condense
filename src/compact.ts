import { noulAnswer } from './request.js';
import { collectToolCalls, estimateTokens, fitState, truncate } from './state.js';
import type {
  CallAnswer,
  CallDecision,
  CompactOptions,
  CompactResult,
  CompactionState,
  DecisionAsker,
  DecisionQuestions,
  Message,
  ResolvedCompactOptions,
  ToolCall,
  ToolUse,
} from './types.js';

export const DEFAULT_OPTIONS: ResolvedCompactOptions = {
  goal: '',
  keepThreshold: 0.5,
  preserveRecentMessages: 6,
  maxStateTokens: 25_000,
  maxRequestTokens: 30_000,
  scorerBatchTokens: 8192,
  truncateHeadChars: 300,
};

/** Tokens the request envelope (`model`, key names) adds around state and questions. */
const REQUEST_OVERHEAD_TOKENS = 20;

/**
 * Slack between the estimated request budget and the scorer's physical batch.
 * systemone (llama-server) rejects a prompt above `-ub` outright; the estimate
 * is chars/words based, so the cap stays below the hard limit.
 */
const REQUEST_TOKEN_MARGIN = 392;

function finite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function resolveOptions(options: CompactOptions = {}): ResolvedCompactOptions {
  // A request is state + one batch of questions + envelope, and systemone
  // does not chunk prompts: llama-server returns 500 when a prompt exceeds
  // its physical batch. Clamp here so an oversized config cannot construct
  // such a request in the first place.
  const scorerBatchTokens = Math.max(
    1,
    finite(options.scorerBatchTokens, DEFAULT_OPTIONS.scorerBatchTokens),
  );
  const maxRequestTokens = Math.min(
    Math.max(1, finite(options.maxRequestTokens, DEFAULT_OPTIONS.maxRequestTokens)),
    Math.max(1, scorerBatchTokens - REQUEST_TOKEN_MARGIN),
  );
  return {
    goal: options.goal ?? DEFAULT_OPTIONS.goal,
    keepThreshold: finite(options.keepThreshold, DEFAULT_OPTIONS.keepThreshold),
    preserveRecentMessages: Math.max(
      0,
      Math.floor(
        finite(options.preserveRecentMessages, DEFAULT_OPTIONS.preserveRecentMessages),
      ),
    ),
    maxStateTokens: Math.min(
      Math.max(1, finite(options.maxStateTokens, DEFAULT_OPTIONS.maxStateTokens)),
      Math.max(1, maxRequestTokens - REQUEST_OVERHEAD_TOKENS - 1),
    ),
    maxRequestTokens,
    scorerBatchTokens,
    truncateHeadChars: Math.max(
      0,
      Math.floor(finite(options.truncateHeadChars, DEFAULT_OPTIONS.truncateHeadChars)),
    ),
  };
}

/** The two `noul` questions asked about one call: keep the call, keep its result. */
export function questionsFor(call: ToolCall): DecisionQuestions {
  // The tool name is embedded in the instructions but bounded: a freak name
  // (thousands of chars) would otherwise price one call's questions above
  // the whole question budget and kill every pass of the session.
  const tool = truncate(call.tool, 48);
  return {
    [`call_${call.id}`]: {
      type: 'noul',
      instructions: `Tool call ${call.id} (${tool}) should stay in the history: knowing this call was made, with its input, still matters for what the assistant does next`,
    },
    [`result_${call.id}`]: {
      type: 'noul',
      instructions: `The full output of tool call ${call.id} (${tool}, ${call.resultChars} chars) should stay in the history verbatim: the assistant still needs its contents and re-running the tool would not do`,
    },
  };
}

/**
 * Splits the candidate calls into batches whose questions, together with the
 * (always complete) state, fit one request.
 */
export function batchCalls(
  calls: readonly ToolCall[],
  stateTokens: number,
  options: Pick<ResolvedCompactOptions, 'maxRequestTokens'>,
): ToolCall[][] {
  const budget = options.maxRequestTokens - stateTokens - REQUEST_OVERHEAD_TOKENS;
  const batches: ToolCall[][] = [];
  let current: ToolCall[] = [];
  let currentTokens = 0;
  for (const call of calls) {
    const tokens = estimateTokens(JSON.stringify(questionsFor(call)));
    if (current.length > 0 && currentTokens + tokens > budget) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    if (current.length === 0 && tokens > budget) {
      throw new Error(
        `state leaves no room for questions (~${stateTokens} of ${options.maxRequestTokens} tokens)`,
      );
    }
    current.push(call);
    currentTokens += tokens;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function decideCall(
  call: Pick<ToolCall, 'id' | 'tool' | 'pinned'>,
  answer: CallAnswer,
  options: Pick<ResolvedCompactOptions, 'keepThreshold'>,
): CallDecision {
  const base = { id: call.id, tool: call.tool, ...answer };
  if (call.pinned) return { ...base, action: 'keep', reason: 'pinned' };
  if (answer.keepResult >= options.keepThreshold) {
    return { ...base, action: 'keep', reason: 'kept' };
  }
  if (answer.keepCall >= options.keepThreshold) {
    return { ...base, action: 'drop_result', reason: 'result_dropped' };
  }
  return { ...base, action: 'drop_call', reason: 'call_dropped' };
}

/**
 * Whether a saved answer can keep its decision without re-asking: every
 * threshold crossing that would change the decision must lie at least
 * `margin` away. `keepResult` guards the keep boundary; `keepCall` guards the
 * drop_result/drop_call split (and, in the drop zone, a more aggressive
 * drop_call).
 */
export function isStableScore(
  answer: Pick<CallAnswer, 'keepCall' | 'keepResult'>,
  threshold: number,
  margin: number,
): boolean {
  if (answer.keepResult >= threshold) return answer.keepResult >= threshold + margin;
  if (answer.keepCall >= threshold) {
    return answer.keepResult <= threshold - margin && answer.keepCall >= threshold + margin;
  }
  return answer.keepResult <= threshold - margin && answer.keepCall <= threshold - margin;
}

async function askBatch(
  asker: DecisionAsker,
  state: CompactionState,
  batch: readonly ToolCall[],
): Promise<Map<string, CallAnswer>> {
  const questions: DecisionQuestions = Object.assign({}, ...batch.map(questionsFor));
  const { answers } = await asker.ask(state, questions);
  return new Map(
    batch.map((call) => [
      call.id,
      {
        keepCall: noulAnswer(answers, `call_${call.id}`),
        keepResult: noulAnswer(answers, `result_${call.id}`),
      },
    ]),
  );
}

function truncatedResultText(text: string, isError: boolean, headChars: number): string {
  if (text.length <= headChars + 120) return text;
  const head = headChars > 0 ? `${text.slice(0, headChars)}\n` : '';
  return `${head}[opencode-condense truncated ${text.length - headChars} chars of this tool result${
    isError ? ' (error)' : ''
  }; re-run the tool if needed]`;
}

/**
 * Rebuilds the conversation from the decisions. A dropped call disappears
 * together with its result; a dropped result keeps a bounded head and note.
 * Messages that lose all their content are removed; untouched messages are
 * returned as the same objects they came in as.
 */
export function applyDecisions(
  messages: readonly Message[],
  decisions: readonly CallDecision[],
  calls: readonly ToolCall[],
  headChars: number,
): Message[] {
  const byId = new Map(calls.map((call) => [call.id, call]));
  const actions = new Map<string, CallDecision['action']>();
  for (const decision of decisions) {
    const call = byId.get(decision.id);
    if (call && decision.action !== 'keep') actions.set(call.tool_use_id, decision.action);
  }
  const kept: Message[] = [];
  for (const message of messages) {
    const touched =
      message.toolUses.some((tool) => actions.has(tool.tool_use_id)) ||
      (message.toolResults ?? []).some((result) => actions.has(result.tool_use_id));
    if (!touched) {
      kept.push(message);
      continue;
    }
    const toolUses = message.toolUses
      .filter((tool) => actions.get(tool.tool_use_id) !== 'drop_call')
      .map((tool) => {
        if (actions.get(tool.tool_use_id) !== 'drop_result') return tool;
        const text = truncatedResultText(
          tool.text ?? '',
          tool.isError ?? false,
          headChars,
        );
        if ((tool.text ?? '') === text) return tool;
        const copy: ToolUse = {
          tool_use_id: tool.tool_use_id,
          tool: tool.tool,
          input: tool.input,
          text,
        };
        if (tool.isError) copy.isError = true;
        return copy;
      });
    const toolResults = (message.toolResults ?? [])
      .filter((result) => actions.get(result.tool_use_id) !== 'drop_call')
      .map((result) => {
        if (actions.get(result.tool_use_id) !== 'drop_result') return result;
        const text = truncatedResultText(result.text, result.isError ?? false, headChars);
        return text === result.text
          ? result
          : {
              tool_use_id: result.tool_use_id,
              text,
              isError: result.isError,
            };
      });
    if (
      !message.toolUses.some(
        (tool) => actions.get(tool.tool_use_id) === 'drop_call',
      ) &&
      !(message.toolResults ?? []).some(
        (result) => actions.get(result.tool_use_id) === 'drop_call',
      ) &&
      toolUses.every((tool, index) => tool === message.toolUses[index]) &&
      toolResults.every(
        (result, index) => result === message.toolResults?.[index],
      )
    ) {
      kept.push(message);
      continue;
    }
    if (message.text.trim().length === 0 && toolUses.length === 0 && toolResults.length === 0) {
      continue;
    }
    const rebuilt: Message = { role: message.role, text: message.text, toolUses };
    if (toolResults.length > 0) rebuilt.toolResults = toolResults;
    kept.push(rebuilt);
  }
  return kept;
}

/** Characters of text, tool input and tool output a message holds. */
export function messageChars(message: Message): number {
  let total = message.text.length;
  for (const tool of message.toolUses) {
    try {
      total += JSON.stringify(tool.input).length;
    } catch {
      total += 20;
    }
  }
  for (const result of message.toolResults ?? []) total += result.text.length;
  return total;
}

export function reductionRatio(result: Pick<CompactResult, 'stats'>): number {
  const { charsBefore, charsAfter } = result.stats;
  return charsBefore === 0 ? 0 : (charsBefore - charsAfter) / charsBefore;
}

function count(decisions: readonly CallDecision[], reason: CallDecision['reason']): number {
  return decisions.filter((decision) => decision.reason === reason).length;
}

/**
 * Compacts a transcript by asking Jev, for every tool call outside the pinned
 * first and newest messages, whether the call and whether its result must
 * stay. The whole history (results omitted, fitted into `maxStateTokens`) is
 * sent as state with every batch of questions.
 *
 * Batches are asked SEQUENTIALLY: the decision backend is a single slot, so
 * fanning them out concurrently only queues identical state+question requests
 * behind each other and makes every late batch time out. If the FIRST batch
 * fails, the original error is rethrown — nothing was scored, so failing loud
 * (dead backend, missing key, ...) stays diagnosable. A batch that fails
 * AFTER one or more succeeded (per-request timeout, pass-budget stop, ...)
 * ends the pass instead: the answers already collected are still applied, and
 * unasked calls fall back to the keep defaults. Throws when the history
 * cannot be fitted; the caller decides whether to fall back.
 *
 * With `callPolicy` (incremental scoring), the policy may skip a candidate
 * and supply its saved answer instead: only the asked calls are fitted and
 * batched, and a pass whose candidates are all carried makes NO request at
 * all. Carried answers are stamped `asked: false` on the decisions so the
 * caller can keep its ledger fresh.
 */
export async function compact(
  messages: readonly Message[],
  asker: DecisionAsker,
  options: CompactOptions = {},
): Promise<CompactResult> {
  const started = Date.now();
  const resolved = resolveOptions(options);
  const calls = collectToolCalls(messages, resolved.preserveRecentMessages);
  const candidates = calls.filter((call) => !call.pinned);
  const charsBefore = messages.reduce((sum, message) => sum + messageChars(message), 0);

  // Incremental scoring: the policy splits the candidates into asked calls
  // (fitted, batched, asked) and carried ones (answered from the caller's
  // ledger; never sent over the wire).
  const policy = options.callPolicy;
  const toAsk: ToolCall[] = [];
  let carried = 0;
  const answers = new Map<string, CallAnswer>();
  for (const call of candidates) {
    const verdict = policy ? policy(call) : { ask: true as const };
    if (verdict.ask) {
      toAsk.push(call);
    } else {
      answers.set(call.id, verdict.saved);
      carried += 1;
    }
  }

  let fitted: { tokens: number; stage: string } = { tokens: 0, stage: '' };
  let batches: ToolCall[][] = [];
  let failedBatches = 0;
  let scoredAny = false;
  if (toAsk.length > 0) {
    // Guarantee the minimum viable request before fitting: even the cheapest
    // single call's questions must fit beside the state. If an unusually large
    // question set would otherwise leave `batchCalls` with nothing it can send,
    // shrink the state (the fold stage can always go smaller) instead of
    // failing the pass — one awkward call must not kill the whole session.
    let cheapest = Number.POSITIVE_INFINITY;
    for (const call of toAsk) {
      cheapest = Math.min(cheapest, estimateTokens(JSON.stringify(questionsFor(call))));
    }
    const stateBudgetForOne = resolved.maxRequestTokens - REQUEST_OVERHEAD_TOKENS - cheapest;
    if (stateBudgetForOne < 1) {
      throw new Error(
        `one tool call's questions exceed the request budget (~${cheapest} tokens, limit ${resolved.maxRequestTokens})`,
      );
    }
    const state = fitState(messages, calls, {
      ...resolved,
      maxStateTokens: Math.min(resolved.maxStateTokens, stateBudgetForOne),
    });
    fitted = state;
    batches = batchCalls(toAsk, state.tokens, resolved);
    for (const batch of batches) {
      try {
        const map = await askBatch(asker, state.state, batch);
        scoredAny = true;
        for (const [id, answer] of map) answers.set(id, answer);
      } catch (error) {
        // Nothing scored yet (the first batch failed): rethrow so the original
        // error (dead backend, missing key, ...) stays diagnosable. A failure
        // after at least one scored batch ends the pass instead: stop
        // hammering a broken backend; the scored batches are applied below and
        // the unasked calls keep their defaults.
        if (!scoredAny) throw error;
        failedBatches += 1;
        break;
      }
    }
  }

  const askedIds = new Set(toAsk.map((call) => call.id));
  const decisions = calls.map((call) => {
    const decision = decideCall(
      call,
      answers.get(call.id) ?? { keepCall: 1, keepResult: 1 },
      resolved,
    );
    decision.tool_use_id = call.tool_use_id;
    if (!call.pinned) decision.asked = askedIds.has(call.id);
    return decision;
  });
  const kept = applyDecisions(
    messages,
    decisions,
    calls,
    resolved.truncateHeadChars,
  );
  return {
    messages: kept,
    decisions,
    stats: {
      messagesBefore: messages.length,
      messagesAfter: kept.length,
      charsBefore,
      charsAfter: kept.reduce((sum, message) => sum + messageChars(message), 0),
      calls: calls.length,
      kept: count(decisions, 'kept'),
      resultsDropped: count(decisions, 'result_dropped'),
      callsDropped: count(decisions, 'call_dropped'),
      pinned: count(decisions, 'pinned'),
      stateTokens: fitted.tokens,
      stateStage: fitted.stage,
      carried,
      requests: batches.length,
      failedBatches,
      ms: Date.now() - started,
    },
  };
}
