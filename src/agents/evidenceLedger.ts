import { estimateTokens } from '../analysis/estimateTokens';
import { diagnoseCommand, failureDespiteExitZero } from './toolFailures';

/**
 * Evidence ledger: a compact, deterministic record of what tools actually showed during a task, kept beside the
 * native history (never replacing it). It feeds the existing context capsule (local agent) and the execution
 * record (all agents). Built only from recorded tool results; model text is kept apart as an unverified claim.
 *
 * Status meanings
 *   observed   – a successful tool result (read, command, edit) whose inputs have not changed since
 *   unresolved – a failed tool result with no verified resolution
 *   resolved   – a failure whose identical action later succeeded (the only resolution counted as verified)
 *   claimed    – a statement in the model's reply; not evidence
 *   stale      – was observed, but a file it depends on changed afterwards (kept for history, never deleted)
 */
export type EvidenceKind = 'read' | 'command' | 'edit' | 'failure' | 'claim';
export type EvidenceStatus = 'observed' | 'unresolved' | 'resolved' | 'claimed' | 'stale';

export interface Evidence {
  key: string;
  kind: EvidenceKind;
  status: EvidenceStatus;
  /** Execution-record operation ids of every observation merged into this entry (oldest first, bounded). */
  operationIds: string[];
  /** Sequence of the latest observation (orders evidence in time). */
  seq: number;
  count: number;
  summary: string;
  /** Bounded excerpt of the actual tool output (commands) or error. */
  detail?: string;
  /** File the evidence is about (reads, edits, file-tool failures). */
  file?: string;
  /** Content fingerprint of `file` (reads: as read; edits: after the edit). */
  version?: string;
  /** Files a command named, with their fingerprints when it ran; a change makes the result stale. */
  inputs?: Record<string, string | undefined>;
  /** A test/check command; its result predates any later edit. */
  validation?: boolean;
  /** For failures: the action signature an identical successful re-run must match. */
  signature?: string;
  resolvedBy?: string;
  staleReason?: string;
  /** For failures: a later different action succeeded on the same target (not a verified resolution). */
  laterSuccess?: string;
  /** For command failures: diagnosed cause (e.g. "assertion at test.js:5"), and earlier causes of the same command. */
  cause?: string;
  causeHistory?: string[];
  /** Normalized command of a command failure (to recognise an unchanged repeat). */
  commandKey?: string;
  /** For resolved failures: files edited between the failure and the verifying re-run (empty: no change in between). */
  resolvedAfter?: string[];
}

export interface Observation {
  kind: 'read' | 'command' | 'edit' | 'claim';
  ok: boolean;
  seq: number;
  operationId?: string;
  tool?: string;
  /** Workspace-relative path. */
  file?: string;
  /** e.g. "140-159" for a ranged read. */
  range?: string;
  command?: string;
  exitCode?: number;
  output?: string;
  error?: string;
  /** Identity of the exact action (same signature succeeding later = verified resolution). */
  signature?: string;
  /** Workspace-relative files a command names (for staleness). */
  files?: string[];
  validation?: boolean;
  /** Free text (claims). */
  text?: string;
}

const MAX_ENTRIES = 200;
const MAX_OPS_PER_ENTRY = 6;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
export const shortOp = (id?: string) => (id ? id.replace(/^op-/, '').slice(0, 8) : '?');

/** The most informative short part of a tool output: error lines first, else head and tail. */
export function outputExcerpt(output: string | undefined, max = 160): string | undefined {
  if (!output) return undefined;
  // Runtime noise that carries no finding: stack frames, caret markers, version banners, separator rules.
  const noise = /^\s+at |^\s*[\^~]+\s*$|^Node\.js v\d|^\s*-{3,}\s*$|^\s*\[eval\]:\d+\s*$/;
  const lines = output.replace(/\r/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() && !noise.test(l));
  if (!lines.length) return undefined;
  const errors = lines.filter((l) => /(Error|Exception)\b|\b(error|failed|fail|cannot|not found|denied|invalid|expected)\b/i.test(l));
  const picked = errors.length ? errors.slice(0, 2) : lines.length <= 3 ? lines : [...lines.slice(0, 2), '…', lines[lines.length - 1]];
  return clip(oneLine(picked.join(' | ')), max);
}

export class EvidenceLedger {
  private readonly entries = new Map<string, Evidence>();

  /** `fingerprint(file)` returns the current content fingerprint of a workspace-relative file (undefined if absent). */
  constructor(private readonly fingerprint: (file: string) => string | undefined = () => undefined) {}

  observe(o: Observation): void {
    if (o.kind === 'claim') {
      if (o.text) this.put({ key: 'claim', kind: 'claim', status: 'claimed', operationIds: [], seq: o.seq, count: 1, summary: clip(oneLine(o.text), 220) }, o);
      return;
    }
    if (!o.ok) {
      const what = o.command ? `\`${clip(oneLine(o.command), 80)}\`` : `${o.tool ?? o.kind}${o.file ? ' ' + o.file : ''}`;
      const key = `failure:${o.signature ?? (o.command ? 'cmd:' + normalizeCommand(o.command) : `${o.tool}:${o.file}`)}`;
      const d = o.command ? diagnoseCommand(`${o.error ?? ''}\n${o.output ?? ''}`) : undefined;
      const cause = d ? `${d.cause}${d.location ? ' at ' + d.location : ''}` : undefined;
      const old = this.entries.get(key);
      // The same command failing for a different reason: the earlier error was fixed, the command still fails.
      const history = old?.cause && old.cause !== cause && old.status === 'unresolved' ? [...(old.causeHistory ?? []), old.cause].slice(-3) : old?.status === 'unresolved' ? old.causeHistory : undefined;
      this.put({ key, kind: 'failure', status: 'unresolved', operationIds: [], seq: o.seq, count: 1, file: o.file, signature: o.signature,
        commandKey: o.command ? normalizeCommand(o.command) : undefined, cause, causeHistory: history,
        summary: `${what}${o.exitCode !== undefined ? ` exit ${o.exitCode}` : ''}${cause ? ` [${cause}]` : ''}`,
        detail: d?.detail ?? outputExcerpt(o.error) ?? outputExcerpt(o.output) }, o);
      return;
    }
    // A success resolves earlier failures of exactly the same action; anything else stays unresolved.
    for (const e of this.entries.values()) {
      if (e.kind !== 'failure' || e.status !== 'unresolved') continue;
      if (o.signature && e.signature === o.signature) {
        e.status = 'resolved';
        e.resolvedBy = o.operationId ?? `#${o.seq}`;
        e.resolvedAfter = [...this.entries.values()].filter((x) => x.kind === 'edit' && x.seq > e.seq && x.seq < o.seq).map((x) => x.file!).slice(0, 4);
      }
      else if (e.file && o.file && e.file === o.file && o.kind === 'edit') e.laterSuccess = o.operationId ?? `#${o.seq}`;
    }
    if (o.kind === 'read' && o.file) {
      this.put({ key: `read:${o.file}:${o.range ?? 'all'}`, kind: 'read', status: 'observed', operationIds: [], seq: o.seq, count: 1, file: o.file,
        version: this.fingerprint(o.file), summary: `${o.file}${o.range ? ' L' + o.range : ''}` }, o);
    } else if (o.kind === 'edit' && o.file) {
      this.put({ key: `edit:${o.file}`, kind: 'edit', status: 'observed', operationIds: [], seq: o.seq, count: 1, file: o.file,
        version: this.fingerprint(o.file), summary: `${o.file}${o.tool && /shell/i.test(o.tool) ? ' (via shell)' : ''}` }, o);
    } else if (o.kind === 'command' && o.command) {
      const inputs: Record<string, string | undefined> = {};
      for (const f of o.files ?? []) inputs[f] = this.fingerprint(f);
      this.put({ key: `command:${normalizeCommand(o.command)}`, kind: 'command', status: 'observed', operationIds: [], seq: o.seq, count: 1,
        summary: `\`${clip(oneLine(o.command), 80)}\` exit ${o.exitCode ?? 0}`, detail: outputExcerpt(o.output, 200), inputs, validation: o.validation }, o);
    }
    this.refresh(o.seq);
  }

  /** Marks evidence whose files changed as stale (history kept). `edits` are seq numbers of later recorded edits. */
  refresh(_now?: number): void {
    const latestEdit = new Map<string, number>();
    for (const e of this.entries.values()) if (e.kind === 'edit' && e.file) latestEdit.set(e.file, Math.max(latestEdit.get(e.file) ?? 0, e.seq));
    const anyEditAfter = (seq: number) => [...latestEdit.values()].some((s) => s > seq);
    for (const e of this.entries.values()) {
      if (e.status !== 'observed') continue;
      if (e.kind === 'read' && e.file) {
        const now = this.fingerprint(e.file);
        if ((e.version !== undefined && now !== e.version) || (latestEdit.get(e.file) ?? 0) > e.seq) this.stale(e, `${e.file} changed after it was read`);
      } else if (e.kind === 'edit' && e.file) {
        const now = this.fingerprint(e.file);
        if (e.version !== undefined && now !== e.version) this.stale(e, `${e.file} changed again after this edit`);
      } else if (e.kind === 'command') {
        const changed = Object.entries(e.inputs ?? {}).filter(([f, v]) => this.fingerprint(f) !== v || (latestEdit.get(f) ?? 0) > e.seq).map(([f]) => f);
        if (changed.length) this.stale(e, `${changed.join(', ')} changed after it ran`);
        else if (e.validation && anyEditAfter(e.seq)) this.stale(e, 'result predates a later edit');
      }
    }
  }

  /**
   * The unresolved failure of this exact command when nothing it could depend on changed since: no recorded edit
   * after it and the files it names unchanged. Rerunning it would most likely fail the same way.
   */
  unchangedFailure(command: string): Evidence | undefined {
    const key = normalizeCommand(command);
    const failure = [...this.entries.values()].find((e) => e.kind === 'failure' && e.status === 'unresolved' && e.commandKey === key);
    if (!failure) return undefined;
    const editedSince = [...this.entries.values()].some((e) => e.kind === 'edit' && e.seq > failure.seq);
    const inputsChanged = commandFiles(command).some((f) => {
      const read = this.entries.get(`read:${f}:all`);
      return read?.version !== undefined && read.version !== this.fingerprint(f);
    });
    return editedSince || inputsChanged ? undefined : failure;
  }

  /** All entries, newest first (history: stale and resolved entries are kept). */
  snapshot(): Evidence[] {
    return [...this.entries.values()].sort((a, b) => b.seq - a.seq);
  }

  /**
   * Capsule lines within `maxTokens`, highest value first: unresolved failures, verified resolutions, fresh
   * validation and command results, edits, then a single line of current reads; stale entries and the model's
   * claim are labelled as such. Deterministic.
   */
  render(maxTokens: number): string[] {
    this.refresh();
    const all = this.snapshot();
    const of = (kind: EvidenceKind, status: EvidenceStatus) => all.filter((e) => e.kind === kind && e.status === status);
    const ref = (e: Evidence) => `[op ${e.operationIds.map(shortOp).slice(-2).join(',')}${e.count > 1 ? ` ×${e.count}` : ''}]`;
    const candidates: string[] = [
      ...of('failure', 'unresolved').slice(0, 3).map((e) => `UNRESOLVED ${e.summary}${e.detail ? ': ' + e.detail : ''}` +
        `${e.causeHistory?.length ? ` (earlier cause ${e.causeHistory.join(' → ')} no longer occurs; the command still fails)` : ''}` +
        `${e.laterSuccess ? ` (a later different edit of this file succeeded [op ${shortOp(e.laterSuccess)}]; not verified as the fix)` : ''} ${ref(e)}`),
      ...of('failure', 'resolved').slice(0, 2).map((e) => `RESOLVED ${e.summary} — the identical action later succeeded [op ${shortOp(e.resolvedBy)}]` +
        `${e.resolvedAfter === undefined ? '' : e.resolvedAfter.length ? ` after edits to ${e.resolvedAfter.join(', ')}` : ' with no recorded change in between (may be intermittent)'} ${ref(e)}`),
      ...of('command', 'observed').filter((e) => e.validation).slice(0, 2).map((e) => `CHECK ${e.summary}${e.detail ? ': ' + e.detail : ''} ${ref(e)}`),
      ...of('command', 'observed').filter((e) => !e.validation).slice(0, 3).map((e) => `RESULT ${e.summary}${e.detail ? ': ' + e.detail : ''} ${ref(e)}`),
      ...(() => { const edits = of('edit', 'observed').slice(0, 6); return edits.length ? [`EDITED (current): ${edits.map((e) => `${e.summary} ${ref(e)}`).join('; ')}`] : []; })(),
      ...(() => {
        const reads = of('read', 'observed');
        if (!reads.length) return [];
        const byFile = new Map<string, string[]>();
        for (const e of reads) byFile.set(e.file!, [...(byFile.get(e.file!) ?? []), e.key.endsWith(':all') ? 'all' : 'L' + e.key.split(':').pop()]);
        return [`READ (unchanged since read; re-read only if needed): ${[...byFile].slice(0, 12).map(([f, r]) => `${f} ${r.join(',')}`).join('; ')}`];
      })(),
      ...(() => { const stale = all.filter((e) => e.status === 'stale'); return stale.length ? [`STALE (inputs changed; do not rely on): ${stale.slice(0, 4).map((e) => `${e.kind} ${e.summary} — ${e.staleReason}`).join('; ')}${stale.length > 4 ? `; +${stale.length - 4} more` : ''}`] : []; })(),
      ...of('claim', 'claimed').slice(0, 1).map((e) => `MODEL CLAIM (not evidence): ${e.summary}`),
    ];
    const kept: string[] = [];
    for (const line of candidates.map((l) => clip(l, 320))) {
      if (estimateTokens(['Evidence ledger (recorded tool results; model claims are not evidence):', ...kept, line].join('\n')) > maxTokens) continue;
      kept.push(line);
    }
    return kept.length ? ['Evidence ledger (recorded tool results; model claims are not evidence):', ...kept] : [];
  }

  private stale(e: Evidence, reason: string): void {
    e.status = 'stale';
    e.staleReason = reason;
  }

  private put(entry: Evidence, o: Observation): void {
    const old = this.entries.get(entry.key);
    const ops = [...(old?.operationIds ?? []), ...(o.operationId ? [o.operationId] : [])].slice(-MAX_OPS_PER_ENTRY);
    this.entries.set(entry.key, { ...entry, operationIds: ops, count: (old?.count ?? 0) + 1 });
    if (this.entries.size > MAX_ENTRIES) {
      // Drop the oldest resolved/stale history first, then the oldest observed reads.
      const victim = this.snapshot().reverse().find((e) => e.status === 'stale' || e.status === 'resolved') ?? this.snapshot().reverse().find((e) => e.kind === 'read');
      if (victim) this.entries.delete(victim.key);
    }
  }
}

/** Stable identity for a command: whitespace collapsed, absolute workspace prefixes not considered. */
export function normalizeCommand(command: string): string {
  return oneLine(command).replace(/["']/g, '').toLowerCase();
}

/** Workspace-relative file paths a command names (for staleness), e.g. data/world_story.json. */
export function commandFiles(command: string): string[] {
  return [...new Set((command.match(/[\w./\\-]+\.(?:json|[cm]?[jt]sx?|py|md|html?|css|ya?ml|toml|txt|cfg|ini|csv|xml)\b/gi) ?? [])
    .map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')))].slice(0, 8);
}

/** Recorded operations (any agent) → observations, for observation-only ledgers (Codex, Claude Code). */
export function observationsFromOperations(ops: Array<{ operationId: string; sequenceNumber: number; operationType: string; status: string; filePath?: string; lineNumber?: number;
  command?: { command: string; exitCode?: number; stdout?: string }; resultSummary?: string }>): Observation[] {
  const out: Observation[] = [];
  for (const op of [...ops].sort((a, b) => a.sequenceNumber - b.sequenceNumber)) {
    if (!['Completed', 'Failed'].includes(op.status)) continue;
    const ok = op.status === 'Completed' && (op.command?.exitCode === undefined || op.command.exitCode === 0) && !(op.command && failureDespiteExitZero(op.command.stdout));
    const base = { ok, seq: op.sequenceNumber, operationId: op.operationId };
    if (op.command) {
      out.push({ ...base, kind: 'command', command: op.command.command, exitCode: op.command.exitCode, output: op.command.stdout, error: ok ? undefined : op.command.stdout ?? op.resultSummary,
        signature: 'cmd:' + normalizeCommand(op.command.command), files: commandFiles(op.command.command), validation: op.operationType === 'Test' });
    } else if (op.operationType === 'Read' && op.filePath) {
      out.push({ ...base, kind: 'read', file: op.filePath, range: op.lineNumber && op.lineNumber > 1 ? `${op.lineNumber}-` : undefined, error: op.resultSummary,
        signature: `read:${op.filePath}:${op.lineNumber ?? 1}` });
    } else if (op.operationType === 'Edit' && op.filePath) {
      out.push({ ...base, kind: 'edit', file: op.filePath, error: op.resultSummary, signature: `edit:${op.operationId}` });
    }
  }
  return out;
}
