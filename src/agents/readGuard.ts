import { estimateTokens } from '../analysis/estimateTokens';

/**
 * Deterministic pre-read checks for the local agent (no model calls). OpenCode asks before each read when its
 * read permission is "ask"; this decides automatically, without involving the user:
 * - overflow: a read whose result would push the next request past the window is rejected with a range that fits
 *   (OpenCode compacts only between steps, so one large step can overflow the window; Ollama then truncates the
 *   prompt and fails, e.g. "no user query found in messages");
 * - redundant: an identical read of an unchanged file whose content is still in context (no compaction since)
 *   is rejected once; a repeated request is allowed, so the agent is never deadlocked.
 */

/** OpenCode 1.19.6 read tool limits (binary constants): lines per call, characters per line, bytes per result. */
export const READ_LIMITS = { lines: 2000, lineChars: 2000, bytes: 51200 } as const;

const READ_SAFETY = 1.15;

export interface ReadEstimate { tokens: number; startLine: number; endLine: number; totalLines: number; tokensPerLine: number }

/** Approximate size of the read tool's result for this file text and range (conservative estimator). */
export function estimateReadResult(text: string, offset?: number, limit?: number): ReadEstimate {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const start = Math.max(1, Math.floor(offset ?? 1));
  const count = Math.max(1, Math.min(Math.floor(limit ?? READ_LIMITS.lines), READ_LIMITS.lines));
  let bytes = 0;
  let tokens = 0;
  let end = start - 1;
  for (let i = start - 1; i < Math.min(lines.length, start - 1 + count); i++) {
    const line = `${i + 1}: ${lines[i].length > READ_LIMITS.lineChars ? lines[i].slice(0, READ_LIMITS.lineChars) : lines[i]}\n`;
    bytes += Buffer.byteLength(line, 'utf8');
    if (bytes > READ_LIMITS.bytes) break;
    tokens += estimateTokens(line);
    end = i + 1;
  }
  const shown = Math.max(1, end - start + 1);
  // The generic estimator undercounts digit-heavy code for real tokenizers (qwen3.8: ~3% under on recorded
  // reads); a guard must err high.
  tokens = Math.ceil(tokens * READ_SAFETY);
  return { tokens: tokens + 60, startLine: start, endLine: Math.max(end, start), totalLines: lines.length, tokensPerLine: tokens / shown };
}

export interface PriorRead { startLine: number; endLine: number; fingerprint: string | undefined; epoch: number }

export type ReadDecision =
  | { allow: true }
  | { allow: false; kind: 'overflow' | 'redundant'; reason: string; message: string };

export function decideRead(input: {
  file: string;
  estimate: ReadEstimate;
  fingerprint: string | undefined;
  /** Provider-reported tokens of the latest finished request (undefined when unknown, e.g. right after compaction). */
  contextTokens: number | undefined;
  /** Estimated results of reads already allowed in the current model step (parallel calls). */
  pendingTokens: number;
  contextLimit: number;
  outputLimit: number;
  prior: PriorRead[];
  /** Compaction count; content read before the latest compaction is no longer verbatim in context. */
  epoch: number;
  /** This exact read was already rejected as redundant once. */
  redundantRejectedBefore: boolean;
}): ReadDecision {
  const { file, estimate: e } = input;
  const range = `lines ${e.startLine}-${e.endLine}`;
  const covering = input.fingerprint !== undefined && input.prior.find((p) => p.fingerprint === input.fingerprint && p.epoch === input.epoch && p.startLine <= e.startLine && p.endLine >= e.endLine);
  if (covering && !input.redundantRejectedBefore) {
    return { allow: false, kind: 'redundant', reason: `${file} ${range} already read, unchanged, still in context`,
      message: `${file} (${range}) was already read in this context and has not changed since; its content is in the earlier tool result. ` +
        'Use that result instead of reading again. If you really need it again, request the same read once more and it will be allowed.' };
  }
  if (input.contextTokens === undefined) return { allow: true };
  // Leave room for the reply: half the output limit (a full reservation would block reads below OpenCode's
  // own compaction threshold, which needs usage to reach context - output).
  const ceiling = input.contextLimit - Math.ceil(input.outputLimit / 2);
  const projected = input.contextTokens + input.pendingTokens + e.tokens;
  if (projected <= ceiling) return { allow: true };
  const headroom = ceiling - input.contextTokens - input.pendingTokens - 60;
  const fitLines = Math.floor(headroom / Math.max(1, e.tokensPerLine));
  const suggestion = fitLines >= 20
    ? `Read at most ${fitLines} lines at a time (offset ${e.startLine}, limit ${fitLines}), or search for the needed symbol first.`
    : 'The context is nearly full. Wait for the results already requested, or continue with what is already known; the runtime compacts the conversation when it is full.';
  return { allow: false, kind: 'overflow', reason: `${file} ${range}: ~${e.tokens} tokens would exceed the context window (~${input.contextTokens + input.pendingTokens} used of ${input.contextLimit})`,
    message: `Reading ${file} (${range}, about ${e.tokens} tokens) would overflow the ${input.contextLimit}-token context window ` +
      `(about ${input.contextTokens + input.pendingTokens} tokens already in use). It was not read. ${suggestion}` };
}
