/**
 * Deterministic tool-failure analysis shared by every agent adapter (no model calls).
 *
 * - classifyFailure: maps an actual tool result to a category, whether retrying can help, and one
 *   concise, actionable next step.
 * - RetryTracker: separates meaningful retries (the target was re-read or changed in between) from
 *   execution loops (the same kind of failure on the same target with no state change).
 * - editStateCheck: inspects the current file before advising on a failed edit.
 * - skippedWork: required commands/files the user asked for without matching execution evidence,
 *   and files a reply claims to have changed without a recorded change.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type FailureCategory =
  | 'tool-unavailable' | 'invalid-arguments' | 'no-op' | 'stale-match' | 'not-found'
  | 'outside-workspace' | 'denied' | 'command-failed' | 'unknown';

export interface ClassifiedFailure {
  category: FailureCategory;
  /** 'no': repeating cannot help; otherwise what must change first. */
  retry: 'no' | 'after-fix' | 'after-state-change';
  advice: string;
}

const RULES: Array<[RegExp, FailureCategory, ClassifiedFailure['retry'], (m: RegExpExecArray) => string]> = [
  [/ripgrep execution failed|spawn \S+ ENOENT|is not recognized as an internal or external command|: command not found/i, 'tool-unavailable', 'no',
    () => 'The tool itself could not run; repeating it fails the same way. Get the information with a different tool (list/glob/read).'],
  [/invalid arguments|SchemaError|expected schema/i, 'invalid-arguments', 'after-fix', (m) => {
    const key = /Missing key at \[[^\]]*?"(\w+)"\]\s*\)?$/m.exec(m.input)?.[1] ?? /Missing key at [^\n]*\["(\w+)"\]/.exec(m.input)?.[1];
    return key ? `The call was missing the required field "${key}". Resend it with every required field.` : 'The arguments did not match the tool schema. Resend with the required fields and types.';
  }],
  [/oldString and newString are identical|No changes to apply/i, 'no-op', 'no',
    () => 'The edit would change nothing. Re-read the target: the change may already be present.'],
  [/Could not find oldString|oldString not found|String to replace not found|old_string .*not found/i, 'stale-match', 'after-state-change',
    () => 'The text to replace is not in the current file. Re-read the exact lines and copy the text from that read.'],
  [/external_directory|outside (?:of )?(?:the )?(?:workspace|project)|prevents you from using this specific tool call/i, 'outside-workspace', 'after-fix',
    () => 'The path is outside the workspace or blocked by policy. Use a workspace-relative path.'],
  [/File not found|ENOENT|no such file|does not exist|cannot find the (?:file|path)/i, 'not-found', 'after-fix',
    () => 'The path does not exist. List the directory to find the correct path before retrying.'],
  [/rejected by the user|declined|not permitted|permission denied|\bdenied\b/i, 'denied', 'no',
    () => 'Denied by the user or policy. Do not repeat the same action; choose another approach or ask.'],
];

export function classifyFailure(text: string, exitCode?: number): ClassifiedFailure {
  for (const [re, category, retry, advice] of RULES) {
    const m = re.exec(text);
    if (m) return { category, retry, advice: advice(m) };
  }
  if ((exitCode !== undefined && exitCode !== 0) || /\bexit(?:ed)?(?: with)? code [1-9]/i.test(text)) {
    return { category: 'command-failed', retry: 'after-state-change', advice: 'The command failed. Fix the cause shown in its output, then run it once more.' };
  }
  return { category: 'unknown', retry: 'after-fix', advice: 'Read the error above and change the approach before retrying.' };
}

/** A few informative lines from command output: error lines first, otherwise the tail. */
export function failureExcerpt(output: string | undefined, max = 300): string {
  const lines = (output ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const errors = lines.filter((l) => /error|assert|fail|exception|traceback|expected|cannot|not defined|undefined/i.test(l));
  const picked = (errors.length ? errors.slice(0, 3) : lines.slice(-3)).join(' | ');
  return picked.length > max ? picked.slice(0, max - 1) + '…' : picked;
}

export interface RetryVerdict { attempt: number; loop: boolean; meaningfulRetry: boolean }

/**
 * Failures are grouped by action kind, category and target (not by exact arguments, which a model
 * varies while looping). A grouped failure restarts at attempt 1 when the target state changed or was
 * refreshed since the previous failure; commands restart after any file change.
 */
export class RetryTracker {
  private readonly failures = new Map<string, { attempt: number; version: string }>();
  private readonly targetVersions = new Map<string, number>();
  private changes = 0;

  /** A successful action: `changed` when it modified files (edit/write), otherwise a read/refresh. */
  touch(target: string | undefined, changed: boolean): void {
    if (changed) this.changes++;
    if (target) this.targetVersions.set(target, (this.targetVersions.get(target) ?? 0) + 1);
  }

  succeed(kind: string, target?: string): void {
    for (const key of [...this.failures.keys()]) if (key.startsWith(`${kind}|`) && key.endsWith(`|${target ?? ''}`)) this.failures.delete(key);
  }

  fail(kind: string, category: FailureCategory, target?: string): RetryVerdict {
    const key = `${kind}|${category}|${category === 'tool-unavailable' ? '' : target ?? ''}`;
    const version = category === 'command-failed' ? `c${this.changes}` : `t${target ? this.targetVersions.get(target) ?? 0 : this.changes}`;
    const previous = this.failures.get(key);
    const sameState = previous?.version === version;
    const attempt = sameState ? previous!.attempt + 1 : 1;
    this.failures.set(key, { attempt, version });
    // An edit that misses twice on an unchanged, unread file is guessing; the correction supplies the real text.
    const limit = ['tool-unavailable', 'no-op', 'denied', 'stale-match'].includes(category) ? 2 : 3;
    return { attempt, loop: attempt >= limit, meaningfulRetry: !!previous && !sameState };
  }

  clear(): void { this.failures.clear(); }
}

/**
 * Whether `target` occurs in `text` up to differences an edit tool may legitimately tolerate: line endings, any
 * whitespace (including indentation) and escape sequences written literally ("\n", "\t", "\"").
 */
export function textOccurs(text: string, target: string): boolean {
  const unescape = (s: string) => s.replace(/\\(n|t|r|"|'|`|\\)/g, (_m, c: string) => ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[c] ?? c);
  const norm = (s: string) => s.replace(/\s+/g, '');
  const hay = norm(text);
  return hay.includes(norm(target)) || hay.includes(norm(unescape(target))) || norm(unescape(text)).includes(norm(unescape(target)));
}

/** Current-file evidence for a failed text replacement (read-only). */
export function editStateCheck(absolute: string, oldString?: string, newString?: string): string | undefined {
  let text: string;
  try { text = fs.readFileSync(absolute, 'utf8'); } catch { return 'Current state: the file does not exist.'; }
  const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (newString && newString.trim() && text.includes(newString)) return 'Current state: the replacement text is already in the file; the change appears to be applied. Verify instead of editing again.';
  if (oldString && norm(text).includes(norm(oldString))) return 'Current state: the text exists but whitespace or line endings differ. Copy it exactly from a fresh read.';
  if (oldString) {
    const first = oldString.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 3);
    const line = first ? text.split(/\r?\n/).findIndex((l) => l.includes(first)) : -1;
    const state = line >= 0 ? `Current state: the first line of the replaced text is at line ${line + 1}, but the following lines differ.` : 'Current state: the replaced text is not in the file (it may have changed or was never there).';
    return `${state} Actual current text to copy from:\n${currentExcerpt(text, oldString)}`;
  }
  return undefined;
}

/**
 * The file's real text for an edit that targeted text it does not contain: the whole file when small,
 * otherwise the region most similar to the intended text. Numbered, bounded, never a guess.
 */
export function currentExcerpt(text: string, intended: string, maxChars = 1500): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const number = (from: number, to: number) => lines.slice(from, to).map((l, i) => `${String(from + i + 1).padStart(4)}| ${l}`).join('\n');
  if (text.length <= maxChars) return number(0, lines.length);
  const words = new Set(intended.toLowerCase().match(/[a-z_$][\w$]{2,}/g) ?? []);
  let best = 0, score = -1;
  for (let i = 0; i < lines.length; i++) {
    const s = (lines[i].toLowerCase().match(/[a-z_$][\w$]{2,}/g) ?? []).filter((w) => words.has(w)).length;
    if (s > score) { score = s; best = i; }
  }
  let from = Math.max(0, best - 8), to = Math.min(lines.length, best + 12);
  let out = number(from, to);
  while (out.length > maxChars && to - from > 4) { from++; to--; out = number(from, to); }
  return `${from > 0 ? '   …\n' : ''}${out}${to < lines.length ? '\n   …' : ''}`;
}

// ---------------------------------------------------------------- prerequisites and claims

const FILE = /[\w./\\-]*[\w-]\.(?:[cm]?[jt]sx?|py|md|json|txt|ya?ml|toml|css|html|go|rs|java|cs|rb|php|sh)\b/g;
const RUNNER = /^(?:node|npm|npx|pnpm|yarn|python3?|py|pytest|go|cargo|dotnet|mvn|gradle|make|deno|bun|ruby|php|java)\b/;

/** Commands the user explicitly asked to run, in backticks or as `run <runner> …`. */
export function requiredCommands(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\b(?:run|execute|re-?run)\s+`([^`\n]+)`/gi)) found.add(m[1].trim());
  for (const m of text.matchAll(/\b(?:run|execute|re-?run)\s+((?:node|npm|npx|pytest|python3?|go|cargo|dotnet|make)\b[^\n.,;`]*)/gi)) found.add(m[1].trim());
  return [...found].filter((c) => RUNNER.test(c));
}

/** Files the user explicitly asked to create. */
export function requestedNewFiles(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\b(?:(?:create|add|write)\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?(?:file\s+)?(?:module\s+)?|new\s+(?:file|module)\s+)`?([\w./\\-]+\.\w+)`?/gi)) {
    if (new RegExp(`^${FILE.source}$`).test(m[1])) found.add(m[1].replace(/\\/g, '/'));
  }
  return [...found];
}

/** Files a reply says it edited/created (sources it merely cites are ignored). */
export function claimedChangedFiles(reply: string): string[] {
  const found = new Set<string>();
  for (const line of reply.split(/\r?\n/)) {
    if (!/\b(?:edited|modified|updated|changed|created|wrote|added to|fixed in)\b|edited files|files changed/i.test(line)) continue;
    if (/\b(?:not|no|never|without|didn't|unchanged|pending|will|would|should|need(?:s|ed)? to)\b/i.test(line)) continue;
    for (const m of line.matchAll(FILE)) {
      const before = line.slice(Math.max(0, (m.index ?? 0) - 16), m.index);
      if (/\b(?:per|from|following|according to|see|using|read)\s*`?$/i.test(before)) continue;
      found.add(m[0].replace(/\\/g, '/').replace(/^\.\//, ''));
    }
  }
  return [...found];
}

export interface WorkEvidence {
  instructions: string[];
  /** Commands actually run, in order, with whether they succeeded. */
  commands: Array<{ command: string; ok: boolean; seq: number }>;
  /** Sequence number of the last successful file change, if any. */
  lastChangeSeq?: number;
  changedFiles: Set<string>;
  exists: (relative: string) => boolean;
  reply?: string;
}

/** Required work without execution evidence. Each entry is concise and states what is missing. */
export function skippedWork(e: WorkEvidence): string[] {
  const out: string[] = [];
  const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
  const text = e.instructions.join('\n');
  for (const command of requiredCommands(text)) {
    const runs = e.commands.filter((c) => same(c.command, command));
    const last = runs.at(-1);
    if (!last) out.push(`Requested command was never run: ${command}`);
    else if (e.lastChangeSeq !== undefined && last.seq < e.lastChangeSeq) out.push(`Requested command was not re-run after the last file change: ${command}`);
  }
  for (const file of requestedNewFiles(text)) if (!e.exists(file)) out.push(`Requested file does not exist: ${file}`);
  if (e.reply) {
    for (const file of claimedChangedFiles(e.reply)) {
      const known = [...e.changedFiles].some((c) => c === file || c.endsWith('/' + file));
      if (!known) out.push(`The reply says ${file} was changed, but no change to it was recorded.`);
    }
  }
  return out;
}

export const relativeTo = (root: string, file: string) => path.relative(root, path.resolve(root, file)).replace(/\\/g, '/');
