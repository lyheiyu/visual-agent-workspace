/**
 * Evidence-based completion verification (deterministic; no model calls).
 *
 * Requirements are derived from the user's own instructions (requested commands, files to create or
 * change, explicit constraints) and checked against recorded execution evidence: file changes and
 * command runs with exit codes, in order. Model statements are never evidence; they are checked as
 * claims against the same records.
 */
import { claimedChangedFiles, requestedNewFiles, requiredCommands } from './toolFailures';

export type RequirementStatus = 'verified' | 'unverified' | 'incomplete' | 'blocked';

export interface Requirement {
  kind: 'command' | 'new-file' | 'change' | 'constraint';
  text: string;
  status: RequirementStatus;
  evidence: string;
  /** Strong items come from explicit wording; inferred ones are reported but never trigger intervention. */
  strength: 'explicit' | 'inferred';
}

export interface ExecutionEvidence {
  instructions: string[];
  commands: Array<{ command: string; exitCode?: number; ok: boolean; seq: number; rejected?: boolean }>;
  changes: Array<{ file: string; seq: number }>;
  exists: (relative: string) => boolean;
  /** Current text of a workspace file (enables reference checks); optional. */
  readText?: (relative: string) => string | undefined;
  reply?: string;
}

export interface Verification {
  requirements: Requirement[];
  /** Completion claims in the final reply that the records contradict or do not support. */
  unsupportedClaims: string[];
  /** Passing runs of requested commands made stale by later file changes. */
  invalidatedTests: string[];
  summary: Record<RequirementStatus, number>;
  claimsCompletion: boolean;
}

const FILE = /[\w./\\-]*[\w-]\.(?:[cm]?[jt]sx?|py|md|json|txt|ya?ml|toml|css|html|go|rs|java|cs|rb|php|sh)\b/g;
const TEST_FILE = /(^|\/)(__tests__|tests?)\/|(^|\/|[._-])(tests?|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/i;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Same command, ignoring quoting, whitespace and absolute directory prefixes of arguments. */
const cmdKey = (s: string) => norm(s.replace(/["']/g, '').replace(/(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])+/g, '').replace(/(^|\s)\.[\\/]/g, '$1'));
const same = (a: string, b: string) => cmdKey(a) === cmdKey(b);
const sentences = (text: string) => text.split(/(?<=[.!?;])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
const fileMatches = (changed: string, wanted: string) => { const c = changed.replace(/\\/g, '/'); const w = wanted.replace(/\\/g, '/').replace(/^\.\//, ''); return c === w || c.endsWith('/' + w); };

export function claimsCompletion(reply: string): boolean {
  return /\b(?:done|completed?|fixed|implemented|resolved|all (?:tests|checks) pass(?:ed)?|tests? (?:now )?pass(?:es|ed)?|successfully)\b|✅|已完成|测试通过/i.test(reply)
    && !/\b(?:waiting for|before (?:I|we) (?:continue|proceed)|shall I|should I|do you want|let me know)\b/i.test(reply);
}

/** Explicit constraints from wording such as "do not modify tests" or "do not change README.md". */
function constraints(text: string): Array<{ text: string; violates: (file: string) => boolean }> {
  const out: Array<{ text: string; violates: (file: string) => boolean }> = [];
  for (const s of sentences(text)) {
    const neg = /\b(?:do not|don't|never|must not|without)\s+(?:modify|change|edit|touch|alter|update)\b/i.exec(s);
    if (!neg) continue;
    const rest = s.slice(neg.index);
    if (/\btests?\b/i.test(rest) && !rest.match(FILE)) out.push({ text: 'Do not modify tests', violates: (f) => TEST_FILE.test(f.replace(/\\/g, '/')) });
    for (const f of rest.match(FILE) ?? []) out.push({ text: `Do not modify ${f}`, violates: (c) => fileMatches(c, f) });
    if (/\b(?:any|anything|files?)\b/i.test(rest) && !rest.match(FILE) && !/\btests?\b/i.test(rest)) out.push({ text: 'Do not modify files', violates: () => true });
  }
  return out;
}

/** Files the instructions ask to change (sentence contains a change verb and no prohibition). */
function expectedChanges(text: string): string[] {
  const found = new Set<string>();
  for (const s of sentences(text)) {
    if (!/\b(?:fix|update|edit|modify|change|add|make|extract|export|document|refactor|rename|implement|move)\b/i.test(s)) continue;
    if (/\b(?:do not|don't|never|must not|without|read[- ]only|only explain)\b/i.test(s)) continue;
    for (const f of s.match(FILE) ?? []) if (!/^(?:run|node|npm)\b/.test(f)) found.add(f.replace(/\\/g, '/'));
  }
  // A file named only inside a backticked command is a command argument, not a change target.
  const commandArgs = new Set(requiredCommands(text).flatMap((c) => c.match(FILE) ?? []));
  return [...found].filter((f) => !commandArgs.has(f));
}

export function verifyCompletion(e: ExecutionEvidence): Verification {
  const text = e.instructions.join('\n');
  const requirements: Requirement[] = [];
  const invalidatedTests: string[] = [];
  const lastChange = e.changes.reduce((m, c) => Math.max(m, c.seq), -1);

  for (const command of requiredCommands(text)) {
    const runs = e.commands.filter((c) => same(c.command, command));
    const last = runs.at(-1);
    const passed = runs.filter((r) => r.ok).at(-1);
    let status: RequirementStatus, evidence: string;
    if (!last) { status = 'incomplete'; evidence = 'Never run.'; }
    else if (last.rejected) { status = 'blocked'; evidence = 'The run was rejected or cancelled.'; }
    else if (!last.ok) { status = 'incomplete'; evidence = `Latest run failed${last.exitCode !== undefined ? ` (exit ${last.exitCode})` : ''}.`; }
    else if (last.seq < lastChange) { status = 'incomplete'; evidence = 'Passed, but files changed afterwards; the result is stale.'; invalidatedTests.push(command); }
    else { status = 'verified'; evidence = `Latest run passed${last.exitCode !== undefined ? ` (exit ${last.exitCode})` : ''} after the last file change.`; }
    if (status === 'incomplete' && passed && passed !== last && !invalidatedTests.includes(command) && passed.seq < lastChange) invalidatedTests.push(command);
    requirements.push({ kind: 'command', text: `Run ${command}`, status, evidence, strength: 'explicit' });
  }

  const created = requestedNewFiles(text);
  for (const file of created) {
    const changed = e.changes.some((c) => fileMatches(c.file, file));
    let status: RequirementStatus = e.exists(file) && changed ? 'verified' : e.exists(file) ? 'unverified' : 'incomplete';
    let evidence = e.exists(file) ? (changed ? 'File exists and its creation was recorded.' : 'File exists, but no recorded change created it.') : 'File does not exist.';
    // Supporting evidence only: an extracted module that nothing imports is suspicious, but import detection is a
    // heuristic (dynamic loading, other languages), so it downgrades to unverified and never triggers correction.
    const sentence = sentences(text).find((s) => s.includes(file)) ?? '';
    if (status === 'verified' && e.readText && /\b(?:extract|move|split|factor out|refactor)\w*\b/i.test(sentence) && /\.(?:[cm]?[jt]sx?|py)$/.test(file)) {
      const stem = file.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.\w+$/, '');
      const importers = [...new Set(e.changes.map((c) => c.file))].filter((f) => !fileMatches(f, file))
        .filter((f) => new RegExp(`(?:require\\(|from\\s+|import\\s+)['"][^'"]*\\b${stem}(?:\\.\\w+)?['"]|^\\s*(?:from|import)\\s+[\\w.]*\\b${stem}\\b`, 'm').test(e.readText!(f) ?? ''));
      if (!importers.length) { status = 'unverified'; evidence = `Created, but no import of ${stem} was found in the changed files (heuristic); check that the extracted code is used.`; }
      else evidence += ` Imported by ${importers.join(', ')}.`;
    }
    requirements.push({ kind: 'new-file', text: `Create ${file}`, strength: 'explicit', status, evidence });
  }

  for (const file of expectedChanges(text).filter((f) => !created.includes(f))) {
    const changed = e.changes.some((c) => fileMatches(c.file, file));
    requirements.push({ kind: 'change', text: `Change ${file}`, strength: 'inferred',
      status: changed ? 'unverified' : 'incomplete',
      evidence: changed ? 'A change was recorded; whether it satisfies the request is not checked deterministically.' : 'No recorded change to this file.' });
  }

  for (const c of constraints(text)) {
    const offending = [...new Set(e.changes.map((x) => x.file).filter((f) => c.violates(f)))];
    requirements.push({ kind: 'constraint', text: c.text, strength: 'explicit', status: offending.length ? 'blocked' : 'verified',
      evidence: offending.length ? `Violated by recorded change(s): ${offending.join(', ')}.` : 'No recorded change violates it.' });
  }

  const unsupportedClaims: string[] = [];
  const reply = e.reply ?? '';
  if (reply) {
    if (/\b(?:all )?tests? (?:now )?pass(?:es|ed)?\b|all tests passed|tests? (?:ran|completed) successfully|测试(?:全部)?通过/i.test(reply)) {
      const testRuns = e.commands.filter((c) => /\btest|spec|pytest|jest|vitest|mocha\b/i.test(c.command));
      const last = testRuns.at(-1);
      if (!last) unsupportedClaims.push('Claims tests pass, but no test run was recorded.');
      else if (!last.ok) unsupportedClaims.push(`Claims tests pass, but the latest recorded test run failed: ${last.command}.`);
      else if (last.seq < lastChange) unsupportedClaims.push(`Claims tests pass, but files changed after the last passing run: ${last.command}.`);
    }
    for (const file of claimedChangedFiles(reply)) {
      if (!e.changes.some((c) => fileMatches(c.file, file))) unsupportedClaims.push(`Says ${file} was changed, but no change to it was recorded.`);
    }
  }
  const summary = { verified: 0, unverified: 0, incomplete: 0, blocked: 0 } as Record<RequirementStatus, number>;
  for (const r of requirements) summary[r.status]++;
  return { requirements, unsupportedClaims, invalidatedTests, summary, claimsCompletion: claimsCompletion(reply) };
}

/** Explicit incomplete items worth one correction: only when the reply claims completion. */
export function correctionItems(v: Verification): string[] {
  if (!v.claimsCompletion) return [];
  return [
    ...v.requirements.filter((r) => r.strength === 'explicit' && r.status === 'incomplete').map((r) => `${r.text}: ${r.evidence}`),
    ...v.unsupportedClaims,
  ];
}

/** One concise line per non-verified item for the activity record. */
export function verificationReport(v: Verification): string[] {
  return [
    ...v.requirements.filter((r) => r.status !== 'verified').map((r) => `${r.status}: ${r.text} — ${r.evidence}`),
    ...v.unsupportedClaims.map((c) => `unsupported claim: ${c}`),
  ];
}
