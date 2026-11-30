import { estimateTokens } from '../analysis/estimateTokens';

export type ContextOwner = 'local' | 'codex' | 'claude-code' | 'reviewer';
const REMAINING: Record<ContextOwner, string> = {
  codex: 'derived: runtime-reported window minus last-turn tokens',
  local: 'derived: configured limit minus per-reply tokens (OpenCode native auto-compaction)',
  'claude-code': 'unavailable: result usage is cumulative per query, not current occupancy',
  reviewer: 'not applicable: each request is stateless and budgeted before sending',
};
export function contextCapabilities(owner: ContextOwner) {
  return { owner, sessionContinuity: owner === 'reviewer' ? 'unsupported' : 'native',
    compaction: owner === 'reviewer' ? 'unsupported; stateless batching' : 'native; not replaced',
    usage: 'provider-reported when available', remainingNativeContext: REMAINING[owner],
    toolResultInterception: 'unsupported by this extension; native runtime retains ownership' };
}

export function contextWindow(setting: number, ...limits: Array<number | undefined>): number {
  const finite = [setting, ...limits].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!finite.length) throw new Error('Context window is unavailable; provide a valid context setting.');
  return Math.floor(Math.min(...finite));
}

export function requestBudget(window: number, output?: number, thinking = false) {
  const reserve = Math.min(output ?? Math.max(512, Math.floor(window * (thinking ? 0.35 : 0.25))), Math.floor(window * 0.45));
  const safety = Math.max(128, Math.ceil(window * 0.1));
  return { window, output: reserve, safety, input: Math.max(0, window - reserve - safety) };
}

/** Occupancy from provider-reported tokens of the latest request; undefined when either input is unknown. */
export function contextOccupancy(window: number | undefined, tokensInContext: number | undefined) {
  if (!window || window <= 0 || tokensInContext === undefined || tokensInContext < 0) return undefined;
  const used = Math.min(tokensInContext, window);
  return { contextWindow: window, usedTokens: used, remainingTokens: window - used, usedPercent: Math.round((used / window) * 100), source: 'derived from provider-reported usage' };
}

/**
 * Why a reply stopped with finish=length, from provider-reported usage only. "context" when prompt plus output
 * filled the configured window, "output" when the output reached the configured output limit, "unknown" when the
 * metrics are missing or match neither (never guessed).
 */
export function lengthStopCause(
  tokens: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | undefined,
  contextLimit: number | undefined,
  outputLimit: number | undefined,
): { cause: 'context' | 'output' | 'unknown'; contextTokens?: number; outputTokens?: number } {
  if (!tokens || (tokens.input === undefined && tokens.output === undefined)) return { cause: 'unknown' };
  const outputTokens = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
  const contextTokens = (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0) + outputTokens;
  if (contextTokens === 0) return { cause: 'unknown', contextTokens, outputTokens };
  // Tolerance for tokenizer rounding and provider accounting (1% of the limit, at least 16 tokens).
  const near = (value: number, limit: number) => value >= limit - Math.max(16, Math.ceil(limit * 0.01));
  if (contextLimit && near(contextTokens, contextLimit)) return { cause: 'context', contextTokens, outputTokens };
  if (outputLimit && near(outputTokens, outputLimit)) return { cause: 'output', contextTokens, outputTokens };
  return { cause: 'unknown', contextTokens, outputTokens };
}

export interface ContextMessage { role: 'system' | 'user' | 'assistant'; content: string }

/** Small extension-owned state supplement; never a replacement for native history. */
export function contextCapsule(input: { original: string; current: string; instructions?: string[]; progress?: string[]; decisions?: string[]; evidence?: string[]; ledger?: string[] }, maxTokens: number): string {
  const sections = [
    ...(input.original === input.current ? [] : ['Original task (reference, retain across compaction):\n' + input.original]),
    // Follow-up messages typed by the user; native compaction may summarise them away.
    ...(input.instructions ?? []).filter(x => x !== input.current && x !== input.original).map(x => 'Earlier user instruction (still in force unless superseded): ' + x),
    ...(input.progress ?? []).map(x => 'Requirement: ' + x),
    ...(input.decisions ?? []).map(x => 'Approval outcome (not a user instruction): ' + x),
    ...(input.evidence ?? []).map(x => 'Execution evidence: ' + x),
    // Evidence ledger lines are already labelled and budgeted by the ledger (one block, kept together).
    ...((input.ledger ?? []).length ? [(input.ledger ?? []).join('\n')] : []),
  ];
  const kept: string[] = [];
  let omitted = 0;
  for (const section of sections) {
    if (estimateTokens([...kept, section].join('\n')) < maxTokens - 80) kept.push(section);
    else omitted++;
  }
  if (omitted) kept.push(`[${omitted} state entries did not fit this supplement; original records remain in native history and the conversation export. This supplement is incomplete.]`);
  return kept.length ? '\nRecorded task state (supplement to native history):\n' + kept.join('\n') : '';
}
export const messageTokens = (messages: ContextMessage[]) => messages.reduce((n, m) => n + estimateTokens(m.content) + 12, 0) + 16;

/** Lossless text splitting; no source lines or instructions are silently dropped. */
export function splitText(text: string, maxTokens: number): string[] {
  if (maxTokens < 32) throw new Error('Insufficient input budget for a useful context fragment.');
  const parts: string[] = [];
  while (text.length) {
    let low = 1, high = text.length, best = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (estimateTokens(text.slice(0, mid)) <= maxTokens) { best = mid; low = mid + 1; } else high = mid - 1;
    }
    if (best < text.length && best > 0 && /[\uD800-\uDBFF]/.test(text[best - 1])) best--;
    if (!best) throw new Error('A source character exceeds the available context budget.');
    // Prefer a line boundary without creating very small fragments.
    const newline = text.lastIndexOf('\n', best - 1);
    if (newline > best * 0.6) best = newline + 1;
    parts.push(text.slice(0, best)); text = text.slice(best);
  }
  return parts;
}

/** Stateless reviewer batching only. Native agent histories are never rewritten. */
export function budgetReviewMessages(messages: ContextMessage[], input: number): ContextMessage[][] {
  const systems = messages.filter((m, i) => m.role === 'system' && messages.findIndex(p => p.role === 'system' && p.content === m.content) === i);
  const data = messages.filter(m => m.role !== 'system');
  const unique = [...systems, ...data];
  if (messageTokens(unique) <= input) return [unique];
  const instructions: ContextMessage = { role: 'system', content: 'This is one bounded part of a larger review. Analyze only the supplied source. Other parts are separate; explicitly identify dependencies or conclusions requiring missing context. Do not assume absent code is missing from the project.' };
  const fixed = [...systems, instructions];
  const available = input - messageTokens(fixed) - 80;
  const batches: ContextMessage[][] = [];
  for (const message of data) for (const part of splitText(message.content, available)) {
    batches.push([...fixed, { role: 'user', content: `[Source role: ${message.role}; fragment ${batches.length + 1}]\n${part}` }]);
  }
  if (!batches.length || batches.some(batch => messageTokens(batch) > input)) throw new Error('System instructions exceed the available review context budget.');
  return batches;
}
